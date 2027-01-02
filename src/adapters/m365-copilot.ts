import { createHash } from "node:crypto";
import type { ProviderAdapter, IncomingMeta, AdapterRequest } from "./base";
import { defaultReasoningLogForNewLevel } from "./reasoning-controls";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../types";
import { namespacedToolName } from "../types";
import { createOpenAIChatAdapter } from "./openai-chat";
import { M365_COPILOT_BASE_URL } from "../providers/m365-copilot-models";
import { m365CopilotClaims } from "../oauth/m365-copilot";
import { SendBudgetExhaustedError, providerErrorDestinationLabel } from "../lib/upstream-retry";
import { estimateTokens } from "../lib/token-estimate";
import { formatMessages, formatToolResponse, parseToolAnswer, type Message, type ToolDef, type ToolChoice } from "./m365-copilot/tools";
import { defaultFramingForModel } from "./m365-copilot/fenced";
import { createM365Conversation, runM365CopilotTurn, m365RequestSocketRoute, M365CopilotTurnError, type M365Conversation, type M365TurnOptions } from "./m365-copilot/transport";
import { m365ImageUrls, uploadM365Images, MAX_IMAGES } from "./m365-copilot/images";

interface ConversationState {
  conversation: M365Conversation;
  sent: number;
  prefix: string;
  replyFingerprint: string;
  replyIdFingerprint: string;
  prefixKey?: string;
  sentImages: number;
  imagePrefix: string;
  accessed: number;
  tail: Promise<void>;
  pendingNote?: string;
}
const conversations = new Map<string, ConversationState>();
const prefixConversations = new Map<string, ConversationState | "ambiguous">();
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
export function clearM365CopilotConversations(): void { conversations.clear(); prefixConversations.clear(); }

function canonicalArgs(raw: string): string {
  try {
    const sort = (v: unknown): unknown => Array.isArray(v) ? v.map(sort)
      : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map(k => [k, sort((v as Record<string, unknown>)[k])])) : v;
    return JSON.stringify(sort(JSON.parse(raw)));
  } catch { return raw.trim(); }
}

function replyFingerprints(text: string, calls: ReadonlyArray<{ id: string; name: string; args: string }>): { full: string; byId: string } {
  return {
    full: digest(JSON.stringify([text.trim(), calls.map(c => [c.id, c.name, canonicalArgs(c.args)])])),
    byId: digest(JSON.stringify([text.trim(), calls.map(c => [c.id, c.name])])),
  };
}

function assistantBlockAt(messages: Message[], start: number): { end: number; full: string; byId: string; syntheticEmptyArgs: boolean } | undefined {
  let end = start;
  const texts: string[] = [];
  const calls: Array<{ id: string; name: string; args: string }> = [];
  let syntheticEmptyArgs = false;
  while (end < messages.length && messages[end]!.role === "assistant") {
    const msg = messages[end]!;
    if (typeof msg.content === "string" && msg.content) texts.push(msg.content);
    else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string") {
          texts.push((part as { text: string }).text);
        }
      }
    }
    const rawCalls = (msg as { tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> }).tool_calls;
    if (Array.isArray(rawCalls)) {
      for (const call of rawCalls) {
        const args = call.function?.arguments ?? "";
        if (args === "{}") syntheticEmptyArgs = true;
        calls.push({ id: call.id ?? "", name: call.function?.name ?? "", args });
      }
    }
    end++;
  }
  if (end === start) return undefined;
  const { full, byId } = replyFingerprints(texts.join(""), calls);
  return { end, full, byId, syntheticEmptyArgs };
}

function conversationScope(
  parsed: OcxParsedRequest, incoming: IncomingMeta, tools: ToolDef[] | undefined,
  claims: ReturnType<typeof m365CopilotClaims>,
): { explicitKey?: string; prefixScope?: string } {
  const scope = parsed._reasoningReplayScope;
  const owner = parsed._acpResumeOwner;
  const principal = parsed._admissionPrincipalId || scope?.clientPrincipalId;
  if ((!principal && !owner?.key) || owner?.signal.aborted) return {};
  const affinity = ["thread-id", "x-session-id", "session-id", "session_id", "x-session-affinity"]
    .map(header => incoming.headers.get(header)?.trim()).find(Boolean);
  const thread = scope?.clientThreadId || parsed._codexOwnThreadId || affinity;
  const base = [claims.oid, claims.tid, parsed.modelId, incoming.providerName, principal,
    scope?.clientPrincipalId, owner?.key, tools?.map(tool => tool.function.name).sort()];
  if (thread || owner?.key) return { explicitKey: digest(JSON.stringify([...base, thread, affinity])) };
  return { prefixScope: digest(JSON.stringify(["prefix", ...base])) };
}

function lookupPrefixState(prefixScope: string, messages: Message[]): ConversationState | undefined {
  for (let i = messages.length - 1; i >= 1; i--) {
    if (messages[i]!.role !== "assistant" || messages[i - 1]!.role === "assistant") continue;
    const block = assistantBlockAt(messages, i);
    if (!block) continue;
    const entry = prefixConversations.get(digest(JSON.stringify([prefixScope, messages.slice(0, i), block.full])));
    if (entry && entry !== "ambiguous") return entry;
  }
  return undefined;
}

function evictPrefixState(state: ConversationState): void {
  if (state.prefixKey && prefixConversations.get(state.prefixKey) === state) {
    prefixConversations.delete(state.prefixKey);
  }
  state.prefixKey = undefined;
}

function acquireConversationState(
  explicitKey: string | undefined, prefixScope: string | undefined, messages: Message[],
): ConversationState {
  const now = Date.now();
  for (const [id, s] of conversations) if (now - s.accessed > 30 * 60_000) conversations.delete(id);
  for (const [id, s] of prefixConversations) if (s !== "ambiguous" && now - s.accessed > 30 * 60_000) prefixConversations.delete(id);
  let state = explicitKey !== undefined
    ? conversations.get(explicitKey)
    : prefixScope !== undefined ? lookupPrefixState(prefixScope, messages) : undefined;
  if (!state) {
    state = { conversation: createM365Conversation(), sent: 0, prefix: "", replyFingerprint: "", replyIdFingerprint: "", sentImages: 0, imagePrefix: "", accessed: now, tail: Promise.resolve() };
    if (explicitKey !== undefined) {
      if (conversations.size >= 64) conversations.delete(conversations.keys().next().value!);
      conversations.set(explicitKey, state);
    }
  }
  return state;
}

function prepareTurnPrompt(
  state: ConversationState, messages: Message[], imageUrls: readonly string[],
  tools: ToolDef[] | undefined, toolChoice: ToolChoice, modelId: string, prefixScope: string | undefined,
): string {
  const assistantReply = state.sent > 0 ? assistantBlockAt(messages, state.sent) : undefined;
  const replyMatched = assistantReply !== undefined && (
    assistantReply.full === state.replyFingerprint
    || (prefixScope === undefined && assistantReply.syntheticEmptyArgs && assistantReply.byId === state.replyIdFingerprint)
  );
  const replyMismatch = state.sent > 0 && state.replyFingerprint !== "" && (
    assistantReply !== undefined ? !replyMatched : prefixScope !== undefined
  );
  let rebuilt = false;
  if (messages.length <= state.sent || state.prefix !== digest(JSON.stringify(messages.slice(0, state.sent)))
    || replyMismatch
    || state.sentImages > imageUrls.length || state.sentImages > 0 && state.imagePrefix !== digest(JSON.stringify(imageUrls.slice(0, state.sentImages)))) {
    evictPrefixState(state);
    state.conversation = createM365Conversation(); state.sent = 0; state.replyFingerprint = ""; state.replyIdFingerprint = ""; state.sentImages = 0; state.imagePrefix = ""; state.pendingNote = undefined;
    rebuilt = true;
  }
  if (rebuilt && imageUrls.length > MAX_IMAGES && messages.some(message => message.role === "assistant")) state.sentImages = imageUrls.length - MAX_IMAGES;
  const fresh = messages.slice(state.sent).filter(message => message.role !== "assistant");
  let text = state.sent === 0 ? formatMessages(messages, tools, toolChoice, undefined, defaultFramingForModel(modelId))
    : fresh.map(message => message.role === "tool" ? formatToolResponse(message, messages) : formatMessages([message])).join("\n\n");
  if (state.pendingNote) { text = state.pendingNote + "\n" + text; state.pendingNote = undefined; }
  if (Buffer.byteLength(text) > 16 * 1024 * 1024) throw new M365CopilotTurnError("Microsoft 365 Copilot request exceeded its size limit", 413);
  return text;
}

function emitToolModeAnswer(
  answer: string, tools: ToolDef[], parsed: OcxParsedRequest, request: AdapterRequest, state: ConversationState,
  emit: (event: AdapterEvent) => void,
): { emittedText: string; emittedToolCalls: number; calls: Array<{ id: string; name: string; args: string }> } {
  const { accepted, result, truncated, document } = parseToolAnswer(answer, tools);
  if (truncated) state.pendingNote = "Only tool calls returned to the client were executed. Any tool output you wrote yourself did not happen; the following is the real client output.";
  if (document) {
    emit({ type: "text_delta", text: accepted });
    return { emittedText: accepted, emittedToolCalls: 0, calls: [] };
  }
  const calls = result.toolCalls.map(call => {
    if (!tools.some(tool => tool.function.name === call.function.name)) throw new M365CopilotTurnError("Microsoft 365 Copilot returned an undeclared tool");
    let args: Record<string, unknown> | undefined;
    try { const value = JSON.parse(call.function.arguments); if (value && typeof value === "object") args = value; }
    catch { throw new M365CopilotTurnError("Microsoft 365 Copilot returned invalid tool arguments"); }
    const alias = request.convertedRoutedNamespaceToolAliases?.get(call.function.name);
    const name = alias ? namespacedToolName(alias.namespace, alias.name) : call.function.name;
    const original = parsed.context.tools?.find(tool => namespacedToolName(tool.namespace, tool.name) === name);
    return { call, name, freeform: original?.freeform === true && typeof args?.input === "string" ? args.input : undefined };
  });
  if (result.textContent) emit({ type: "text_delta", text: result.textContent });
  for (const { call, name, freeform } of calls) {
    emit({ type: "tool_call_start", id: call.id, name });
    emit({ type: "tool_call_delta", arguments: freeform ?? call.function.arguments });
    emit({ type: "tool_call_end" });
  }
  return {
    emittedText: result.textContent ?? "",
    emittedToolCalls: calls.length,
    calls: calls.map(({ call }) => ({ id: call.id, name: call.function.name, args: call.function.arguments })),
  };
}

function recordPrefixState(prefixScope: string | undefined, messages: Message[], state: ConversationState): void {
  if (prefixScope === undefined) return;
  evictPrefixState(state);
  const nextKey = digest(JSON.stringify([prefixScope, messages, state.replyFingerprint]));
  if (prefixConversations.size >= 64) prefixConversations.delete(prefixConversations.keys().next().value!);
  const prior = prefixConversations.get(nextKey);
  prefixConversations.set(nextKey, prior && prior !== state ? "ambiguous" : state);
  state.prefixKey = nextKey;
}

export function createM365CopilotAdapter(provider: OcxProviderConfig, deps: { turn?: (options: M365TurnOptions) => Promise<string> } = {}): ProviderAdapter {
  const formatter = createOpenAIChatAdapter({ ...provider, adapter: "openai-chat" });
  return {
    name: "m365-copilot", reportsPhysicalSends: true,
    buildRequest: (parsed, incoming) => formatter.buildRequest(parsed, incoming),
    parseStream: (response, budget, tier) => formatter.parseStream(response, budget, tier),
    parseResponse: (response, budget, tier) => formatter.parseResponse!(response, budget, tier),
    async runTurn(parsed: OcxParsedRequest, incoming: IncomingMeta, emit: (event: AdapterEvent) => void) {
      if (provider.baseUrl.replace(/\/$/, "") !== M365_COPILOT_BASE_URL) throw new M365CopilotTurnError("Microsoft 365 Copilot requires its fixed Microsoft endpoint", 400);
      const token = provider.apiKey;
      if (!token) { emit(new M365CopilotTurnError("Sign in to Microsoft 365 Copilot first", 401).event()); return; }
      let claims: ReturnType<typeof m365CopilotClaims>;
      try { claims = m365CopilotClaims(token); }
      catch { emit(new M365CopilotTurnError("Microsoft 365 Copilot returned an invalid work-account token", 401).event()); return; }
      const request = await formatter.buildRequest(parsed, incoming);
      let messages: Message[];
      let tools: ToolDef[] | undefined;
      let toolChoice: ToolChoice;
      try { const body = JSON.parse(request.body); messages = body.messages; tools = body.tools; toolChoice = body.tool_choice; }
      finally { request.releaseBodyObservation?.(); }
      request.body = "";
      if (!Array.isArray(messages)) throw new M365CopilotTurnError("Microsoft 365 Copilot request has no messages", 400);
      const { explicitKey, prefixScope } = conversationScope(parsed, incoming, tools, claims);
      const state = acquireConversationState(explicitKey, prefixScope, messages);
      const previous = state.tail;
      let release!: () => void;
      state.tail = new Promise(resolve => { release = resolve; });
      await previous;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      try {
        incoming.abortSignal?.throwIfAborted();
        const route = m365RequestSocketRoute({ ...provider, providerFetch: incoming.providerFetch });
        const imageUrls = m365ImageUrls(parsed.context.messages);
        const text = prepareTurnPrompt(state, messages, imageUrls, tools, toolChoice, parsed.modelId, prefixScope);
        const toolMode = !!tools?.length && toolChoice !== "none";
        let thinkingText = "";
        heartbeat = setInterval(() => emit({ type: "heartbeat" }), 5_000);
        const images = await uploadM365Images(imageUrls.slice(state.sentImages), token, parsed.modelId, state.conversation.conversationId, provider, incoming.abortSignal, incoming.translatorBudget, () => {
          incoming.beforeCredentialSend?.();
          incoming.beforePhysicalSend?.();
        });
        const answer = await (deps.turn ?? runM365CopilotTurn)({ token, model: parsed.modelId, text, images, conversation: state.conversation, signal: incoming.abortSignal, budget: incoming.translatorBudget,
          route, beforeConnect: incoming.beforeCredentialSend,
          onText: delta => { if (!toolMode) emit({ type: "text_delta", text: delta }); },
          onThinking: thinking => { if (!thinking) return; thinkingText += thinking; emit({ type: "thinking_delta", thinking }); },
          beforeSend: () => {
            incoming.beforeCredentialSend?.();
            incoming.beforePhysicalSend?.();
            const admission = incoming.sendBudget?.reserveDispatch({ sendClass: "initial", targetKey: "m365-copilot|" + parsed.modelId + "|" + digest(claims.oid + claims.tid) });
            if (admission && !admission.allowed) throw new SendBudgetExhaustedError(providerErrorDestinationLabel("m365-copilot"));
            if (admission) {
              let used = false;
              try { used = admission.permit.use(); } finally { if (!used) admission.permit.release(); }
              if (!used) throw new SendBudgetExhaustedError(providerErrorDestinationLabel("m365-copilot"));
            }
            incoming.onReasoningLog?.(defaultReasoningLogForNewLevel(parsed.options.reasoning));
            incoming.onPhysicalSend?.({ ordinal: 1 });
          },
        });
        const outcome = toolMode
          ? emitToolModeAnswer(answer, tools!, parsed, request, state, emit)
          : { emittedText: answer, emittedToolCalls: 0, calls: [] };
        const fingerprints = replyFingerprints(outcome.emittedText, outcome.calls);
        state.sent = messages.length;
        state.prefix = digest(JSON.stringify(messages));
        state.replyFingerprint = fingerprints.full;
        state.replyIdFingerprint = fingerprints.byId;
        state.accessed = Date.now();
        state.sentImages = imageUrls.length;
        state.imagePrefix = digest(JSON.stringify(imageUrls));
        recordPrefixState(prefixScope, messages, state);
        const inputTokens = estimateTokens(JSON.stringify([messages, tools ?? []], (key, value) => key === "image_url" ? "[image]" : value), parsed.modelId) + imageUrls.length * 256;
        const outputTokens = estimateTokens(answer + thinkingText, parsed.modelId);
        emit({ type: "done", stopReason: outcome.emittedToolCalls ? "tool_use" : "stop", endTurn: outcome.emittedToolCalls === 0, usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true } });
      } catch (error) {
        if (explicitKey !== undefined && conversations.get(explicitKey) === state) conversations.delete(explicitKey);
        evictPrefixState(state);
        if (error instanceof M365CopilotTurnError) emit(error.event());
        else throw error;
      } finally { if (heartbeat) clearInterval(heartbeat); release(); }
    },
  };
}
