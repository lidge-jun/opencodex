import { randomUUID } from "node:crypto";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { stripBracketedModelSuffix } from "../../lib/model-suffix";
import { configuredReasoningEfforts, mapReasoningEffort } from "../../reasoning-effort";
import { modelInList, type AdapterEvent, type OcxParsedRequest, type OcxProviderConfig } from "../../types";
import { confirmedPersistentTools, persistentProtocolError } from "../anthropic-persistent";
import type { ProviderAdapter } from "../base";
import { chatMaxImages } from "./image-limit";
import { thinkingBudgetForEffort } from "./reasoning-wire";
import { TRUNCATED_FINISH } from "./response-events";
import { createOpenAIChatToolNameRegistry, openAIChatToolNameIdentities } from "./tool-name-registry";
import { isRecord as record } from "./tool-call-validation";

type Expected = NonNullable<OcxParsedRequest["_providerPersistent"]>;
type Row = Record<string, unknown>;
type Block = Row & { type: string };
interface ViewMessage { role: "user" | "assistant"; content: string | Block[]; reasoning?: string }
interface PersistentChatView extends Row {
  model: string;
  system: Block[];
  tools?: Row[];
  thinking: unknown;
  tool_choice?: { type: string; disable_parallel_tool_use?: true };
  messages: ViewMessage[];
}

const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const closed = (value: Row, keys: ReadonlySet<string>) => Object.keys(value).every(key => keys.has(key) || value[key] === undefined);

const requestKeys = new Set(["model", "messages", "stream", "stream_options", "max_tokens", "tools", "tool_choice",
  "parallel_tool_calls", "temperature", "top_p", "stop", "presence_penalty", "frequency_penalty", "response_format",
  "prompt_cache_key", "provider", "reasoning_split", "contextTier",
  "reasoning_effort", "reasoning", "thinking", "thinking_budget"]);
const assistantKeys = new Set(["role", "content", "tool_calls", "reasoning_content", "reasoning_details"]);
const callKeys = new Set(["id", "type", "function", "extra_content"]);
const effortKeys = ["reasoning_effort", "reasoning", "thinking", "thinking_budget"] as const;
const synthetic = /^\[ocx\] no tool result was recorded for /;
const syntheticId = /^call_(?:ocx_minted|orphan)_/;

const persistentChatModel = (provider: OcxProviderConfig, modelId: string) =>
  provider.modelSuffixBracketStrip ? stripBracketedModelSuffix(modelId) : modelId;

function effortMatches(body: Row, provider: OcxProviderConfig, { modelId, effort, maxOutputTokens }: Expected): boolean {
  const sent = effortKeys.filter(key => body[key] !== undefined);
  if (effort === "default") return sent.length === 0;
  const ladder = configuredReasoningEfforts(provider, modelId);
  const wire = mapReasoningEffort(provider, modelId, effort);
  if (!sent.length || ladder !== undefined && !ladder.includes(effort)) return false;
  return sent.every(key => {
    if (key === "reasoning_effort") return wire !== undefined && body.reasoning_effort === wire;
    if (key === "thinking_budget") return modelInList(provider.thinkingBudgetModels, modelId)
      && wire === effort && body.thinking_budget === thinkingBudgetForEffort(effort, maxOutputTokens);
    const value = body[key];
    if (!record(value)) return false;
    if (key === "thinking") return Object.keys(value).length === 1 && (value.type === "enabled" || value.type === "adaptive");
    return Object.keys(value).length === 2 && value.enabled === true && wire !== undefined && value.effort === wire;
  });
}

function contentText(content: unknown): string | undefined {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || !content.every(part => record(part) && part.type === "text" && typeof part.text === "string")) return;
  return content.map(part => part.text).join("");
}

const parts = new Set(["text", "image_url", "file"]);
function userContent(content: unknown): boolean {
  return typeof content === "string" ? content.length > 0 : Array.isArray(content) && content.length > 0
    && content.every(part => record(part) && typeof part.type === "string" && parts.has(part.type));
}

function assistantContent(message: Row): { text: string; reasoning?: string } | undefined {
  let content = message.content;
  let reasoning: unknown = message.reasoning_content;
  if (message.reasoning_details !== undefined) {
    const details = message.reasoning_details;
    if (reasoning !== undefined || !Array.isArray(details) || details.length !== 1 || !record(details[0])) return;
    reasoning = details[0].text;
    if (typeof reasoning !== "string") return;
  }
  if (Array.isArray(content) && record(content[0]) && content[0].type === "thinking") {
    if (reasoning !== undefined) return;
    reasoning = contentText(content[0].thinking);
    content = content.slice(1);
  }
  const text = contentText(content);
  if (text === undefined || reasoning !== undefined && typeof reasoning !== "string") return;
  return { text, ...(typeof reasoning === "string" ? { reasoning } : {}) };
}

function toolListIssue(tools: unknown): string | undefined {
  if (tools === undefined) return;
  if (!Array.isArray(tools)) return "Invalid Chat tool list";
  const names = new Set<unknown>();
  for (const tool of tools) {
    if (!record(tool) || tool.type !== "function" || !record(tool.function) || !nonblank(tool.function.name)
      || names.has(tool.function.name)) return "Expected distinct client tools";
    names.add(tool.function.name);
  }
}

const resultKeys = new Set(["role", "tool_call_id", "content"]);
const inputKeys = new Set(["role", "content"]);

class HistoryCheck {
  private readonly seen = new Set<unknown>();
  private readonly pending = new Set<unknown>();
  private last: unknown;

  message(message: unknown, first: boolean): string | undefined {
    if (!record(message)) return "Invalid Chat message";
    const { role, content } = message;
    if (this.pending.size && role !== "tool") return "Missing Chat tool result";
    this.last = role;
    if (role === "tool") {
      return !closed(message, resultKeys) || !this.pending.delete(message.tool_call_id)
        || typeof content !== "string" || synthetic.test(content) ? "Invalid Chat tool result" : undefined;
    }
    if (role === "assistant") return this.assistant(message);
    if (role !== "user" && role !== "system" && role !== "developer") return "Unexpected Chat message role";
    return closed(message, inputKeys) && (first && role === "system" ? typeof content === "string" : userContent(content))
      ? undefined : "Invalid Chat user history";
  }

  private assistant(message: Row): string | undefined {
    const value = closed(message, assistantKeys) ? assistantContent(message) : undefined;
    if (!value || message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) return "Invalid Chat assistant history";
    for (const call of (message.tool_calls ?? []) as unknown[]) {
      if (!record(call) || !closed(call, callKeys) || !nonblank(call.id) || syntheticId.test(call.id) || this.seen.has(call.id)
        || call.type !== "function" || !record(call.function) || !nonblank(call.function.name)
        || !callInput(call.function.arguments)) return "Invalid Chat tool call";
      this.seen.add(call.id);
      this.pending.add(call.id);
    }
  }

  end(): string | undefined {
    if (this.pending.size) return "Missing Chat tool result";
    if (this.last === "assistant") return "Incomplete Chat history";
  }
}

export function checkPersistentChatRequest(body: unknown, expected: Expected, provider: OcxProviderConfig): string | undefined {
  if (!record(body) || body.model !== persistentChatModel(provider, expected.modelId)) return "Unexpected Chat model";
  if (!closed(body, requestKeys)) return "Unexpected Chat request field";
  if (body.stream !== true || !Number.isSafeInteger(expected.maxOutputTokens) || expected.maxOutputTokens <= 0
    || body.max_tokens !== expected.maxOutputTokens) return "Unexpected Chat output limit or stream mode";
  if (!effortMatches(body, provider, expected)) return "Unexpected Chat reasoning effort";
  if (body.tool_choice !== undefined && body.tool_choice !== "auto" && body.tool_choice !== "none") return "Unexpected Chat tool choice";
  const toolIssue = toolListIssue(body.tools);
  if (toolIssue) return toolIssue;
  if (!Array.isArray(body.messages) || !body.messages.length) return "Incomplete Chat history";
  const history = new HistoryCheck();
  for (const [index, message] of body.messages.entries()) {
    const issue = history.message(message, index === 0);
    if (issue) return issue;
  }
  return history.end();
}

function callInput(text: unknown): Row | undefined {
  if (typeof text !== "string") return;
  try {
    const value: unknown = JSON.parse(text || "{}");
    return record(value) ? value : undefined;
  } catch { return; }
}

/** Providers may drop or replace reasoning in older answers, so only the newest is compared. */
export function persistentChatView(body: Row, parsed: OcxParsedRequest, provider: OcxProviderConfig): PersistentChatView {
  const names = createOpenAIChatToolNameRegistry(openAIChatToolNameIdentities(parsed), provider.baseUrl === "https://www.workbuddy.ai/v2");
  const capped = chatMaxImages(provider, parsed.modelId) !== undefined;
  const block = (part: Row): Block => capped && (part.type === "image_url" || typeof part.text === "string" && part.text.startsWith("[image omitted: "))
    ? { type: "image" } : part as Block;
  const list = body.messages as Row[];
  const leading = list[0]?.role === "system";
  const messages: ViewMessage[] = [];
  let results: Block[] | undefined;
  for (const message of leading ? list.slice(1) : list) {
    if (message.role === "tool") {
      if (!results) messages.push({ role: "user", content: results = [] });
      results.push({ type: "tool_result", tool_use_id: message.tool_call_id, content: message.content });
      continue;
    }
    results = undefined;
    if (message.role !== "assistant") {
      const { content } = message;
      messages.push({ role: "user", content: typeof content === "string" ? content : (content as Row[]).map(block) });
      continue;
    }
    const { text, reasoning } = assistantContent(message)!;
    const blocks: Block[] = text.trim() ? [{ type: "text", text }] : [];
    for (const call of (message.tool_calls ?? []) as { id: string; function: { name: string; arguments: string } }[]) {
      blocks.push({ type: "tool_use", id: call.id, name: names.restore(call.function.name), input: callInput(call.function.arguments) });
    }
    messages.push({ role: "assistant", content: blocks, ...(reasoning ? { reasoning } : {}) });
  }
  const none = body.tool_choice === "none";
  const single = parsed.options.parallelToolCalls === false;
  return {
    model: body.model as string,
    system: leading ? [{ type: "text", text: list[0]!.content as string }] : [],
    ...(Array.isArray(body.tools) ? { tools: body.tools.map(tool => ({ ...tool.function, name: names.restore(tool.function.name) })) } : {}),
    thinking: effortKeys.map(key => body[key] ?? null),
    ...(none || body.tools && single ? { tool_choice: { type: none ? "none" : "auto", ...(single && !none ? { disable_parallel_tool_use: true as const } : {}) } } : {}),
    messages,
  };
}

const finished = new Set(["stop", "end_turn", "eos", "stop_sequence"]);
const toolStops = new Set(["tool_calls", "function_call", "tool_use"]);

function replyEnd(event: Extract<AdapterEvent, { type: "done" }>, reply: {
  calls: number; open: boolean; broken: boolean; refused: boolean; text: boolean;
}): AdapterEvent {
  const { stopReason: reason, usage } = event;
  if (reason && TRUNCATED_FINISH.has(reason)) return { type: "incomplete", reason: "max_tokens", retryable: false, usage };
  if (reason === "content_filter") return event;
  if (reply.broken) return persistentProtocolError("Invalid tool arguments", usage);
  const ended = !!reason && (finished.has(reason) || toolStops.has(reason));
  if (reply.calls) return ended && !reply.open ? { ...event, stopReason: "tool_use" } : persistentProtocolError("Unclear end of a tool call", usage);
  if (reason && toolStops.has(reason) && !reply.refused) return persistentProtocolError("Missing tool call", usage);
  if (!reply.text) return persistentProtocolError(reply.refused ? "Tool call in a reply without tools" : "Empty answer", usage);
  return { ...event, stopReason: ended ? "end_turn" : undefined };
}

export async function* checkedEvents(source: AsyncIterable<AdapterEvent>, expected: Expected): AsyncGenerator<AdapterEvent> {
  const ids = new Set<string>();
  let text = false;
  let refused = false;
  let skip = false;
  let open = false;
  let broken = false;
  let args = "";
  for await (const event of source) {
    switch (event.type) {
      case "text_delta": text ||= event.text.trim().length > 0; yield event; break;
      case "tool_call_start": {
        // The backend can ignore tool_choice "none" or a request for one call at a time.
        skip = !expected.tools?.size || !!expected.singleTool && ids.size > 0;
        refused ||= !expected.tools?.size;
        if (skip) break;
        if (!expected.tools?.has(event.name)) { yield persistentProtocolError("Undeclared or disabled tool"); return; }
        // Some servers number calls from zero in every reply. A summary can hide the earlier one.
        const fresh = nonblank(event.id) && event.id.length <= 256 && !ids.has(event.id) && !expected.usedToolIds?.has(event.id);
        const id = fresh ? event.id : "call_" + randomUUID().replaceAll("-", "");
        ids.add(id);
        args = "";
        open = true;
        yield { ...event, id };
        break;
      }
      case "tool_call_delta": if (!skip) { args += event.arguments; yield event; } break;
      case "tool_call_end":
        if (skip) { skip = false; break; }
        open = false;
        if (event.incomplete || !callInput(args)) { broken = true; break; }
        yield event;
        break;
      case "done": yield replyEnd(event, { calls: ids.size, open, broken, refused, text }); return;
      default: yield event; if (event.type === "error" || event.type === "incomplete") return;
    }
  }
}

export function withPersistentChat(adapter: ProviderAdapter): ProviderAdapter {
  return {
    ...adapter,
    parseStream(response, budget: TranslatorBudget, tier, context) {
      const events = adapter.parseStream(response, budget, tier, context);
      const expected = context?.providerPersistent;
      return expected ? confirmedPersistentTools(checkedEvents(events, expected), budget, expected.toolFailure) : events;
    },
  };
}
