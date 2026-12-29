import { assistantReplayContent } from "../../responses/assistant-replay";
import { isTruncatedStopReason } from "../../responses/truncated-stop-reason";
import { sumCreditReadings } from "../../usage/credit-billing";
import { releaseTranslatedEvent, retainTranslatedEventBatch, type TranslatorBudget } from "../../lib/translator-budget";
import type { InboundWire } from "../../providers/registry";
import { namespacedToolName } from "../../types";
import { sumProviderCosts, withIncompleteCharges } from "../../usage/provider-cost";
import type {
  AdapterEvent,
  OcxAssistantMessage,
  OcxMessage,
  OcxParsedRequest,
  OcxUsage,
} from "../../types";

const ACTIONABLE_REQUEST_RE = /(?:\b(?:add|change|check|continue|create|debug|delete|deploy|edit|execute|fix|implement|inspect|keep going|modify|patch|proceed|refactor|remove|review|run|test|update|write)\b|继续|接着|往下|升级|修改|改(?:一下|下)?|修复|实现|添加|新增|删除|重构|更新|运行|执行|检查|查看|排查|调试|创建|写入|提交|推送|部署|看下|改成|修一下)/iu;
const PLAN_ONLY_REQUEST_RE = /(?:暂时不要(?:调用|使用)工具|不要调用工具|不用执行|只回复(?:计划|方案)|(?:只|先|给|说|写|出|来)(?:我)?(?:一个|个|一下|份)?[^。！？\n]{0,8}?(?:计划|方案|草案|提案|思路)|(?:计划|方案|草案|提案|思路)(?:就(?:行|好|可以)|即可)|\b(?:just give|provide)\s+(?:me\s+)?(?:a\s+)?plan\b|\b(?:do not|don't)\s+(?:use|call)\s+tools?\b|\b(?:write|draft|outline|propose|give|provide|create|make|share|suggest|sketch)\s+(?:me\s+)?(?:a\s+|an\s+|the\s+|your\s+)?(?:(?:brief|concise|short|detailed|high[-\s]?level|rough|quick|step[-\s]?by[-\s]?step|implementation|migration|refactor(?:ing)?|design|technical)\s+)*(?:plan|proposal|draft|outline|approach|strategy|design\s+doc)\b)/iu;
const PLAN_INTENT_RE = /(?:\b(?:i(?:'|’)m going to|i will|i(?:'|’)ll|let me|next i)\b|我(?:先|会|将|接下来)|下一步)/iu;
const PLAN_OR_COMPLETION_RE = /(?:\b(?:i(?:'|’)m going to|i will|i(?:'|’)ll|let me|next i|i(?:'|’)ve (?:already )?(?:added|applied|changed|completed|fixed|implemented|modified|updated))\b|\b(?:done|completed|fixed|implemented|updated|applied)\b|我(?:先|会|将|接下来)|下一步|已(?:经)?(?:修改|修复|完成|应用|更新|实现|处理)|完成了|已经好了)/iu;
const WAITING_FOR_USER_RE = /(?:[?？]\s*$|需要我|请(?:确认|选择|提供)|是否|要不要|可以吗|\b(?:do you want|should i|which file|please confirm|please provide)\b)/iu;
const EXPLICIT_CONTINUE_RE = /^(?:继续|接着|往下|go on|continue|proceed|keep going)\s*[.!。！]?$/iu;
const MAX_ANNOUNCEMENT_CHARS = 280;
const MAX_RETAINED_EVENTS = 1_024;
// JavaScript string code units, not UTF-8 bytes or a process-wide memory limit.
const MAX_RETAINED_CONTENT_CHARS = 64 * 1_024;

export const TERMINAL_GUARD_NUDGE =
  "你刚才只描述了计划，没有执行任何工具。不要再次解释计划，现在立即调用必要工具执行用户任务。" +
  "只有工具返回后才总结；如果确实无法执行，请明确说明阻塞原因。";

// The usual plan nudge would wrongly ask for work the browser already did.
const BROWSER_ANSWER_NUDGE =
  "The browser completion marker was delivered as commentary. Continue from the results already obtained. " +
  "If finished or blocked, give the user your answer now. Do not repeat the marker or redo completed work.";
const BROWSER_COMPLETION_START = '::browser-complete{title="';

/** Reads a leading marker across deltas one character at a time, so a title of any length needs no buffer. */
class MarkerReader {
  private matched = 0;
  private title: "empty" | "text" | "escape" | "closed" = "empty";

  /** The index after the marker in this delta, "open" while more text can still complete it, or "other". */
  read(text: string): number | "open" | "other" {
    for (let i = 0; i < text.length; i++) {
      const char = text[i]!;
      if (this.matched < BROWSER_COMPLETION_START.length) {
        if (this.matched === 0 && /\s/.test(char)) continue;
        if (char !== BROWSER_COMPLETION_START[this.matched++]) return "other";
      } else if (this.title === "closed") {
        return char === "}" ? i + 1 : "other";
      } else if (this.title === "escape") {
        if (char !== '"' && char !== "\\") return "other";
        this.title = "text";
      } else if (char === "\\") this.title = "escape";
      else if (char === '"' && this.title === "text") this.title = "closed";
      else if (/["\r\n]/.test(char)) return "other";
      else this.title = "text";
    }
    return "open";
  }
}

function hasCurrentBrowserResult(parsed: OcxParsedRequest): boolean {
  for (let i = parsed.context.messages.length - 1; i >= 0; i--) {
    const message = parsed.context.messages[i];
    if (message.role === "user") break;
    if (message.role === "toolResult"
      && namespacedToolName(message.toolNamespace, message.toolName) === "mcp__cua_repl__js") return true;
  }
  return false;
}

/** Codex consumes this directive as a standalone commentary item. The Responses
 * bridges infer that phase at assistant_boundary, so even fragmented prefixes can
 * stream immediately. A provider can put the answer in the very same delta. */
class BrowserCompletion {
  private reader: MarkerReader | undefined = new MarkerReader();
  /** The client has an open message that can still turn out to be the marker. */
  private headOpen = false;
  /**
   * Reasoning after that message. It closes the message, and a closed message can no longer take the
   * sources of a search. So it waits until text follows, which takes them, or nothing does.
   */
  private held: AdapterEvent[] = [];
  private heldChars = 0;
  matched = false;
  hasAnswer = false;

  /** Whether all text so far is the marker or can still become it. */
  get markerOnly(): boolean {
    return this.reader !== undefined || (this.matched && !this.hasAnswer);
  }

  /** Sends the held reasoning. `textFollows` leaves the sources to that text instead of the message before. */
  *release(textFollows = false, budget?: TranslatorBudget): Generator<AdapterEvent> {
    if (this.held.length === 0) return;
    this.headOpen = false;
    if (textFollows) {
      const boundary: AdapterEvent = { type: "assistant_boundary", keepSources: true };
      if (budget) retainTranslatedEventBatch([boundary], budget);
      yield boundary;
    }
    this.heldChars = 0;
    yield* this.held.splice(0);
  }

  *forward(event: AdapterEvent, budget?: TranslatorBudget): Generator<AdapterEvent> {
    if (event.type === "heartbeat") { yield event; return; }
    if (event.type !== "text_delta" || event.anthropicThinkingSignature) {
      const closesMessage = event.type === "thinking_delta" || event.type === "redacted_thinking" || event.type === "text_delta";
      if (this.headOpen && (closesMessage || (event.type === "thinking_signature" && this.held.length > 0))) {
        this.held.push(event);
        this.heldChars += JSON.stringify(event).length;
        // Long reasoning must not stay hidden. The marker usually completes, so the answer gets the sources.
        if (this.held.length === MAX_RETAINED_EVENTS || this.heldChars > MAX_RETAINED_CONTENT_CHARS) yield* this.release(true, budget);
        // The provider is still working. Without this the bridge could take the wait for a stall.
        else yield { type: "heartbeat" };
        return;
      }
      yield* this.release();
      yield event;
      return;
    }
    if (event.text) yield* this.release(true, budget);
    let cut = 0;
    if (this.reader) {
      const end = this.reader.read(event.text);
      if (typeof end === "string") {
        this.hasAnswer ||= /\S/.test(event.text);
        if (end === "other") this.reader = undefined;
        this.headOpen = end === "open" && (this.headOpen || event.text.length > 0);
        yield event;
        return;
      }
      this.matched = true;
      this.headOpen = false;
      cut = end;
      this.reader = undefined;
    } else if (!this.matched || this.hasAnswer) {
      this.hasAnswer ||= /\S/.test(event.text);
      yield event;
      return;
    }
    const answer = event.text.slice(cut).trimStart();
    this.hasAnswer = answer.length > 0;
    const output: AdapterEvent[] = [];
    if (cut) output.push({ type: "text_delta", text: event.text.slice(0, cut) }, { type: "assistant_boundary", keepSources: true });
    if (answer) output.push({ type: "text_delta", text: answer });
    if (budget) {
      releaseTranslatedEvent(event, budget);
      retainTranslatedEventBatch(output, budget);
    }
    yield* output;
  }
}

/**
 * The same marker rules for a hosted tool loop, which collects each model iteration itself and so
 * never passes through `guardTerminalEventStream`. One instance covers one client request.
 */
export class HostedBrowserTurn {
  private completion: BrowserCompletion | undefined;
  private awaitingAnswer = false;

  /** Undefined unless the current turn already holds a Browser Use result. */
  static forRequest(parsed: OcxParsedRequest): HostedBrowserTurn | undefined {
    return hasCurrentBrowserResult(parsed) ? new HostedBrowserTurn() : undefined;
  }

  beginIteration(): void {
    this.completion = new BrowserCompletion();
  }

  /** Splits the marker from the events of one iteration on their way to the client. */
  *deliver(events: Iterable<AdapterEvent>, budget?: TranslatorBudget): Generator<AdapterEvent> {
    for (const event of events) {
      if (event.type === "tool_call_start") {
        yield* this.release();
        this.completion = undefined;
      }
      if (this.completion) yield* this.completion.forward(event, budget);
      else yield event;
    }
  }

  /** Sends what still waited for more text. Needed when the rest of the iteration is not delivered here. */
  *release(): Generator<AdapterEvent> {
    if (this.completion) yield* this.completion.release();
  }

  /** Whether the delivered iteration, which ended cleanly without a tool call, still owes an answer. */
  owesAnswer(terminal: AdapterEvent | undefined): boolean {
    return this.completion !== undefined && terminal?.type === "done" && terminal.stopReason === "end_turn"
      && (this.completion.matched || this.awaitingAnswer) && !this.completion.hasAnswer;
  }

  /**
   * The messages that ask for the missing answer. Returns undefined when the turn was already asked
   * once: the caller then fails it with `browserAnswerMissingEvent`.
   */
  askForAnswer(parsed: OcxParsedRequest, events: readonly AdapterEvent[]): OcxMessage[] | undefined {
    if (this.awaitingAnswer) return undefined;
    this.awaitingAnswer = true;
    const added = buildContinuationRequest(parsed, events, BROWSER_ANSWER_NUDGE).context.messages
      .slice(parsed.context.messages.length);
    // A later iteration may sign its thinking over this request. Block form keeps the nudge's wire
    // bytes the same once it is no longer the last message, like the search loop's own nudges.
    return added.map(message => message.role === "developer" && typeof message.content === "string"
      ? { ...message, content: [{ type: "text" as const, text: message.content }] } : message);
  }
}

export function browserAnswerMissingEvent(): Extract<AdapterEvent, { type: "error" }> {
  return { type: "error", status: 502, code: "terminal_continuation_failed",
    message: "Provider ended the browser turn without an answer", errorType: "server_error" };
}

export type TerminalGuardDecision = "pass" | "continue" | "ambiguous";

export interface TerminalTurnAnalysis {
  decision: TerminalGuardDecision;
  reason: "normal" | "waiting_for_user" | "no_tools" | "no_actionable_request" | "no_execution_claim" | "recent_tool_activity" | "substantive_answer" | "suspicious_no_tool";
  assistantText: string;
  userText: string;
  hasToolCall: boolean;
}

function messageText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .filter((part): part is { type?: unknown; text?: unknown } => !!part && typeof part === "object")
    .filter(part => part.type === "text" && typeof part.text === "string")
    .map(part => part.text as string)
    .join("");
}

function latestUserText(parsed: OcxParsedRequest): string {
  for (let i = parsed.context.messages.length - 1; i >= 0; i -= 1) {
    const message = parsed.context.messages[i];
    if (message.role === "user") return messageText(message.content);
  }
  return "";
}

function recentTurnHasToolActivity(parsed: OcxParsedRequest): boolean {
  let latestUserIndex = -1;
  for (let i = parsed.context.messages.length - 1; i >= 0; i -= 1) {
    if (parsed.context.messages[i]?.role === "user") {
      latestUserIndex = i;
      break;
    }
  }
  if (latestUserIndex < 0) return false;
  let lastAssistant: OcxAssistantMessage | undefined;
  for (let i = latestUserIndex - 1; i >= 0; i -= 1) {
    const message = parsed.context.messages[i];
    if (message.role === "assistant") {
      lastAssistant = message;
      break;
    }
  }
  if (lastAssistant?.role === "assistant") {
    const hasToolCall = lastAssistant.content.some(part => part.type === "toolCall");
    const text = lastAssistant.content
      .filter(part => part.type === "text")
      .map(part => part.text)
      .join("");
    if (!hasToolCall && PLAN_INTENT_RE.test(text)) return false;
  }
  for (let i = latestUserIndex - 1; i >= 0 && parsed.context.messages[i]?.role !== "user"; i -= 1) {
    const message = parsed.context.messages[i];
    if (message.role === "toolResult") return true;
    if (message.role === "assistant" && message.content.some(part => part.type === "toolCall")) return true;
  }
  return false;
}

/**
 * Reports whether the current turn already executed tools: a tool call or tool result after the
 * latest user message. A text-only plan announcement after the last tool activity means the turn
 * stalled there, so it does not count, matching `recentTurnHasToolActivity`.
 */
function toolActivitySinceLatestUser(parsed: OcxParsedRequest): boolean {
  for (let i = parsed.context.messages.length - 1; i >= 0; i -= 1) {
    const message = parsed.context.messages[i];
    if (message.role === "user") return false;
    if (message.role === "toolResult") return true;
    if (message.role !== "assistant") continue;
    if (message.content.some(part => part.type === "toolCall")) return true;
    const text = message.content
      .filter(part => part.type === "text")
      .map(part => part.text)
      .join("");
    if (PLAN_INTENT_RE.test(text)) return false;
  }
  return false;
}

function assistantText(events: readonly AdapterEvent[]): string {
  return events
    .filter((event): event is Extract<AdapterEvent, { type: "text_delta" }> => event.type === "text_delta")
    .map(event => event.text)
    .join("");
}

/**
 * Classifies a finished upstream turn that made no tool call. `continue` means the model only
 * announced work for an actionable request, so the relay re-asks it with `TERMINAL_GUARD_NUDGE`.
 * A completion summary after tool activity in the same turn passes; a renewed first-person plan
 * announcement (`PLAN_INTENT_RE`) after that activity is still continued.
 */
export function analyzeTerminalTurn(parsed: OcxParsedRequest, events: readonly AdapterEvent[]): TerminalTurnAnalysis {
  const userText = latestUserText(parsed);
  const text = assistantText(events);
  const hasToolCall = events.some(event => event.type === "tool_call_start");
  if (hasToolCall) {
    return { decision: "pass", reason: "normal", assistantText: text, userText, hasToolCall };
  }
  if (!parsed.context.tools || parsed.context.tools.length === 0 || parsed.options.toolChoice === "none") {
    return { decision: "pass", reason: "no_tools", assistantText: text, userText, hasToolCall };
  }
  if (!ACTIONABLE_REQUEST_RE.test(userText)) {
    return { decision: "pass", reason: "no_actionable_request", assistantText: text, userText, hasToolCall };
  }
  if (PLAN_ONLY_REQUEST_RE.test(userText)) {
    return { decision: "pass", reason: "no_actionable_request", assistantText: text, userText, hasToolCall };
  }
  if (toolActivitySinceLatestUser(parsed) && !PLAN_INTENT_RE.test(text)) {
    return { decision: "pass", reason: "recent_tool_activity", assistantText: text, userText, hasToolCall };
  }
  if (EXPLICIT_CONTINUE_RE.test(userText) && recentTurnHasToolActivity(parsed)) {
    return { decision: "pass", reason: "recent_tool_activity", assistantText: text, userText, hasToolCall };
  }
  if (WAITING_FOR_USER_RE.test(text)) {
    return { decision: "pass", reason: "waiting_for_user", assistantText: text, userText, hasToolCall };
  }
  if (text.trim().length > MAX_ANNOUNCEMENT_CHARS) {
    return { decision: "pass", reason: "substantive_answer", assistantText: text, userText, hasToolCall };
  }
  if (!PLAN_OR_COMPLETION_RE.test(text)) {
    return { decision: "ambiguous", reason: "no_execution_claim", assistantText: text, userText, hasToolCall };
  }
  return { decision: "continue", reason: "suspicious_no_tool", assistantText: text, userText, hasToolCall };
}

function assistantMessageFromEvents(events: readonly AdapterEvent[], timestamp: number): OcxAssistantMessage | undefined {
  const content = assistantReplayContent(events);
  if (content.length === 0) return undefined;
  return { role: "assistant", content, timestamp };
}

export function buildContinuationRequest(parsed: OcxParsedRequest, events: readonly AdapterEvent[], nudge = TERMINAL_GUARD_NUDGE): OcxParsedRequest {
  const messages = [...parsed.context.messages];
  // One clock read for the whole rebuild. Two Date.now() calls could straddle a millisecond
  // boundary, which made the retained-heartbeat contract test fail intermittently in CI on a
  // 1ms skew between the assistant message and the nudge that follows it.
  const timestamp = Date.now();
  const assistant = assistantMessageFromEvents(events, timestamp);
  if (assistant) messages.push(assistant);
  messages.push({ role: "developer", content: nudge, timestamp });
  return { ...parsed, context: { ...parsed.context, messages } };
}

export interface GuardedEventStreamOptions {
  parsed: OcxParsedRequest;
  firstEvents: AsyncIterable<AdapterEvent>;
  continuation: (parsed: OcxParsedRequest) => AsyncIterable<AdapterEvent> | Promise<AsyncIterable<AdapterEvent>>;
  /**
   * Physical sends made by this request's continuations so far. A lazy continuation can be
   * refused before it sends, and then it owes no charge reading. Without this callback, every
   * continuation that was created counts as sent.
   */
  continuationSends?: () => number;
  adapterName?: string;
  inboundWire?: InboundWire;
  /** Buffered translations own event leases even when one text block becomes two. */
  bufferedBudget?: TranslatorBudget;
  maxAutoContinuations?: number;
  /**
   * Receives the usage of the legs the guard re-asked, so the caller can meter them. When it is
   * set, a successful terminal carries only the final leg's usage: clients size their context
   * window from it, and every leg re-sends the whole conversation, so a sum reads as a context
   * about twice its real size (#8877). A truncated `done` (rendered incomplete), an
   * `incomplete` or `error` terminal, and a final leg without usage carry the sum of every leg
   * and hand nothing to this callback. Without it, the terminal always carries the sum.
   */
  onHiddenUsage?: (usage: OcxUsage) => void;
}

/**
 * Events that are useful to the downstream stream consumer but carry no state used by the
 * terminal-continuation decision or its rebuilt request. Keep them out of the retained event
 * list so adapter liveness markers and arbitrarily large tool-argument fragments cannot make
 * the guard's per-turn memory grow without adding any continuation semantics.
 */
export function isTerminalGuardPassthroughOnly(event: AdapterEvent): boolean {
  return event.type === "heartbeat" || event.type === "tool_call_delta";
}

/** Passes a source on. If reading it fails, the reasoning that still waited for more text goes out first. */
async function* releaseOnFailure(source: AsyncIterable<AdapterEvent>, browser: BrowserCompletion): AsyncGenerator<AdapterEvent> {
  let reading = true;
  try {
    for await (const event of source) {
      reading = false;
      yield event;
      reading = true;
    }
  } catch (error) {
    // While an event is out, only closing the source can throw: nobody listens any more.
    if (reading) yield* browser.release();
    throw error;
  }
}

/** Merge two reported usages (canonical Responses convention). Shared with the advisor guard. */
export function mergeUsage(first: OcxUsage | undefined, second: OcxUsage | undefined, firstIsAttempt = false): OcxUsage | undefined {
  if (!first || !second) {
    const usage = first ?? second;
    return firstIsAttempt ? withIncompleteCharges(usage) : usage;
  }
  const sumOptional = (key: keyof OcxUsage): number | undefined => {
    const left = first[key];
    const right = second[key];
    return typeof left === "number" || typeof right === "number"
      ? (typeof left === "number" ? left : 0) + (typeof right === "number" ? right : 0)
      : undefined;
  };
  const cachedInputTokens = sumOptional("cachedInputTokens");
  const cacheReadInputTokens = sumOptional("cacheReadInputTokens");
  const cacheCreationInputTokens = sumOptional("cacheCreationInputTokens");
  const cacheCreation1hInputTokens = sumOptional("cacheCreation1hInputTokens");
  const reasoningOutputTokens = sumOptional("reasoningOutputTokens");
  const providerCredits = sumCreditReadings([first.providerCredits, second.providerCredits]);
  const providerCost = sumProviderCosts([first.providerCost, second.providerCost]);
  const inputTokens = first.inputTokens + second.inputTokens;
  const outputTokens = first.outputTokens + second.outputTokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
    ...(cacheCreation1hInputTokens !== undefined ? { cacheCreation1hInputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    ...(providerCredits !== undefined ? { providerCredits } : {}),
    ...(providerCost ? { providerCost } : {}),
    ...(first.estimated || second.estimated ? { estimated: true } : {}),
  };
}

/**
 * Forward adapter events and re-ask only short, suspicious no-tool completions.
 * Retention is bounded per turn; tools or overflow disable analysis without truncating output.
 * Reported usage from completed legs survives a continuation-factory failure. Unreported
 * usage stays absent, and source-iteration failures propagate to the caller's transport handler.
 *
 * @param options Initial stream, parsed history, and continuation callback. The caller owns
 * provider opt-in; the continuation limit defaults to one and is clamped to at most two.
 * @yields Content events, internal assistant boundaries, and terminal events with
 * accumulated reported usage when available (only the final leg's on a successful terminal when
 * `onHiddenUsage` takes the earlier legs). Returning the iterator closes its active source.
 */
export async function* guardTerminalEventStream(options: GuardedEventStreamOptions): AsyncGenerator<AdapterEvent> {
  const maxContinuations = Math.max(0, Math.min(2, Math.floor(options.maxAutoContinuations ?? 1)));
  let parsed = options.parsed;
  let continuations = 0;
  let sendsBeforeLeg = 0;
  let accumulatedUsage: OcxUsage | undefined;
  let source: AsyncIterable<AdapterEvent> = options.firstEvents;
  const browserTurn = options.adapterName === "anthropic" && (options.inboundWire ?? "responses") === "responses"
    && maxContinuations > 0 && hasCurrentBrowserResult(parsed);
  let awaitingBrowserAnswer = false;
  /** Whether the current leg is a continuation that reached the provider. */
  const continuationSent = (): boolean => continuations > 0
    && (options.continuationSends === undefined || options.continuationSends() > sendsBeforeLeg);

  while (true) {
    let browser = browserTurn ? new BrowserCompletion() : undefined;
    const seen: AdapterEvent[] = [];
    let retainedContentChars = 0;
    let retainedText = "";
    let analysisEnabled = (options.adapterName === "anthropic" || options.adapterName === "openai-chat")
      && maxContinuations > 0 && (continuations < maxContinuations || options.adapterName === "openai-chat");
    let terminalSeen = false;
    for await (const event of browser ? releaseOnFailure(source, browser) : source) {
      // Liveness markers and tool argument fragments are passed through to the bridge, but
      // neither analyzeTerminalTurn nor buildContinuationRequest consumes them. Retaining the
      // fragments would duplicate arbitrarily large argument payloads in `seen` for no effect.
      if (isTerminalGuardPassthroughOnly(event)) {
        yield event;
        continue;
      }
      if (event.type === "tool_call_start" || event.type === "web_search_call_begin"
        || event.type === "done" || event.type === "incomplete" || event.type === "error") yield* browser?.release() ?? [];
      if (event.type === "done") {
        terminalSeen = true;
        const recoverBrowser: boolean = browser !== undefined && event.stopReason === "end_turn"
          && (browser.matched || awaitingBrowserAnswer) && !browser.hasAnswer;
        // Never re-ask twice or rebuild from partial history after a retention overflow.
        if (recoverBrowser && (awaitingBrowserAnswer || !analysisEnabled)) {
          yield { type: "error", status: 502, code: "terminal_continuation_failed",
            message: "Provider ended the browser turn without an answer", errorType: "server_error",
            usage: mergeUsage(accumulatedUsage, event.usage, continuationSent()) };
          return;
        }
        const analysis = analysisEnabled && !browser?.matched && !awaitingBrowserAnswer
          ? analyzeTerminalTurn(parsed, seen)
          : { decision: "pass" as const };
        const normalStop = event.stopReason !== "max_tokens" && event.stopReason !== "content_filter";
        if (normalStop && (recoverBrowser || analysis.decision === "continue") && continuations < maxContinuations) {
          accumulatedUsage = mergeUsage(accumulatedUsage, event.usage, continuationSent());
          continuations += 1;
          awaitingBrowserAnswer = recoverBrowser;
          parsed = buildContinuationRequest(parsed, seen, recoverBrowser ? BROWSER_ANSWER_NUDGE : TERMINAL_GUARD_NUDGE);
          seen.length = 0;
          retainedText = "";
          if (!recoverBrowser) yield { type: "assistant_boundary" };
          sendsBeforeLeg = options.continuationSends?.() ?? 0;
          try {
            source = await options.continuation(parsed);
          } catch (error) {
            yield {
              type: "error",
              message: error instanceof Error ? error.message : String(error),
              ...(accumulatedUsage ? { usage: accumulatedUsage } : {}),
            };
            return;
          }
          break;
        }
        if (normalStop && analysis.decision === "continue" && options.adapterName === "openai-chat") {
          yield { type: "error", status: 502, code: "terminal_continuation_failed",
            message: "Provider announced work again without calling a tool", errorType: "server_error",
            usage: mergeUsage(accumulatedUsage, event.usage, continuationSent()) };
          return;
        }
        if (options.onHiddenUsage && accumulatedUsage && event.usage && !isTruncatedStopReason(event.stopReason)) {
          options.onHiddenUsage(accumulatedUsage);
          yield event;
          return;
        }
        const usage = mergeUsage(accumulatedUsage, event.usage, continuationSent());
        yield usage ? { ...event, usage } : event;
        return;
      }
      if (event.type === "incomplete" || event.type === "error") {
        terminalSeen = true;
        const usage = mergeUsage(accumulatedUsage, event.usage, continuationSent());
        yield usage ? { ...event, usage } : event;
        return;
      }
      if (event.type === "tool_call_start" || event.type === "web_search_call_begin") browser = undefined;
      const delivered = browser ? [...browser.forward(event, options.bufferedBudget)] : [event];
      if (analysisEnabled) {
        if (event.type === "tool_call_start") {
          // A real tool call permanently rules out a no-tool continuation for this turn.
          analysisEnabled = false;
        } else if (
          event.type === "text_delta"
          || event.type === "thinking_delta"
          || event.type === "thinking_signature"
          || event.type === "redacted_thinking"
        ) {
          const content = event.type === "text_delta"
            ? event.text
            : event.type === "thinking_delta"
              ? event.thinking
              : event.type === "thinking_signature"
                ? event.signature
                : event.data;
          const retainedLength = content.length + (event.type === "text_delta" && browser
            ? event.anthropicThinkingSignature?.length ?? 0 : 0);
          if (
            seen.length >= MAX_RETAINED_EVENTS
            || retainedLength > MAX_RETAINED_CONTENT_CHARS - retainedContentChars
          ) {
            analysisEnabled = false;
          } else {
            retainedContentChars += retainedLength;
            if (event.type === "text_delta" && !(browser && event.anthropicThinkingSignature)) retainedText += content;
            // Match analyzeTerminalTurn's trimmed-text semantics, including split padding.
            // The marker is no announcement, and its re-ask needs the history whatever its title length.
            if (!browser?.markerOnly && retainedText.trim().length > MAX_ANNOUNCEMENT_CHARS) {
              analysisEnabled = false;
            } else {
              seen.push(event);
            }
          }
        }
        if (!analysisEnabled) {
          // Never rebuild a continuation from truncated thinking or a partial turn.
          seen.length = 0;
          retainedText = "";
        }
      }
      yield* delivered;
    }
    if (!terminalSeen) {
      yield* browser?.release() ?? [];
      return;
    }
  }
}
