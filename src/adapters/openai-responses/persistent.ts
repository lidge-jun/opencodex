import { createHash } from "node:crypto";
import { stripBracketedModelSuffix } from "../../lib/model-suffix";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { configuredReasoningEfforts, mapReasoningEffort } from "../../reasoning-effort";
import { inlineDocumentDataUrl } from "../../responses/inline-document";
import { namespacedToolName, type AdapterEvent, type OcxAssistantMessage, type OcxContentPart, type OcxParsedRequest, type OcxProviderConfig } from "../../types";
import { confirmedPersistentTools, persistentProtocolError } from "../anthropic-persistent";
import type { ProviderAdapter } from "../base";
import { checkedEvents } from "../openai-chat/persistent";
import { translateZedOpenAiStream } from "../zed-openai-stream";
import { responsesPayloads } from "../zed-responses-payloads";
import { isPlainObject as record } from "./internal";
import type { TurnReasoning } from "./turn-reasoning";

type Expected = NonNullable<OcxParsedRequest["_providerPersistent"]>;
type Row = Record<string, unknown>;
type Block = Row & { type: string };
interface ViewMessage { role: "user" | "assistant"; content: Block[]; reasoning?: string }

const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const closed = (value: Row, keys: ReadonlySet<string>) => Object.keys(value).every(key => keys.has(key) || value[key] === undefined);
const ENCRYPTED_REASONING = "reasoning.encrypted_content";

function inputParts(content: string | OcxContentPart[]): Row[] {
  if (typeof content === "string") return [{ type: "input_text", text: content }];
  return content.map(part => {
    if (part.type === "text") return { type: "input_text", text: part.text };
    if (part.type === "image") return { type: "input_image", image_url: part.imageUrl, ...(part.detail ? { detail: part.detail } : {}) };
    if (part.type === "document") return { type: "input_file", file_data: inlineDocumentDataUrl(part), ...(part.filename !== undefined ? { filename: part.filename } : {}) };
    return { type: "input_" + part.type };
  });
}

function replyItems(message: OcxAssistantMessage, plain: boolean, phased: boolean, reasoning: TurnReasoning | undefined, before: string, custom: Set<string>): Row[] {
  const text = message.content.map(part => part.type === "text" ? part.text : "").join("");
  const first = message.content.find(part => part.type === "toolCall")?.id;
  const items: Row[] = [];
  let prose: { type: "output_text"; text: string } | undefined;
  let started = false;
  for (const part of message.content) {
    if (part.type === "text") {
      if (!part.text) continue;
      if (prose) { prose.text += part.text; continue; }
      if (!started) items.push(...reasoning?.beforeText(first, text, before) ?? []);
      started = true;
      items.push({ type: "message", role: "assistant", content: [prose = { type: "output_text", text: part.text }],
        ...(phased && message.phase ? { phase: message.phase } : {}) });
    } else if (part.type === "thinking") {
      if (!plain || !part.thinking.trim()) continue;
      prose = undefined;
      items.push({ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: part.thinking }] });
    } else {
      prose = undefined;
      const name = namespacedToolName(part.namespace, part.name);
      items.push(...reasoning?.beforeCall(part.id) ?? []);
      if (part.customWireName !== undefined && typeof part.arguments.input === "string") {
        custom.add(part.id);
        items.push({ type: "custom_tool_call", call_id: part.id, name, input: part.arguments.input });
      } else items.push({ type: "function_call", call_id: part.id, name, arguments: JSON.stringify(part.arguments) });
    }
  }
  return items;
}

const spoken = (message: OcxParsedRequest["context"]["messages"][number]): unknown[] => message.role === "assistant"
  ? [message.role, message.content.map(part => part.type === "text" ? part.text : "").join(""),
    message.content.flatMap(part => part.type === "toolCall" ? [[part.id, part.namespace, part.name, part.arguments]] : [])]
  : [message.role, message.role === "toolResult" ? message.toolCallId : null, message.content];

function conversation(parsed: OcxParsedRequest, plain: boolean): { items: Row[]; before: string } {
  const reasoning = plain ? undefined : parsed._providerPersistent?.turnReasoning;
  let before = "";
  const phased = /(?:^|\/)gpt-/i.test(parsed.modelId);
  const items: Row[] = [];
  const held: Row[] = [];
  const open = new Set<string>();
  const custom = new Set<string>();
  for (const message of parsed.context.messages) {
    if (message.role === "assistant") {
      items.push(...replyItems(message, plain, phased, reasoning, before, custom));
      for (const part of message.content) if (part.type === "toolCall") open.add(part.id);
    } else if (message.role === "toolResult") {
      open.delete(message.toolCallId);
      items.push({ type: custom.has(message.toolCallId) ? "custom_tool_call_output" : "function_call_output", call_id: message.toolCallId,
        output: typeof message.content === "string" ? message.content : inputParts(message.content) });
      if (!open.size) items.push(...held.splice(0));
    } else {
      (open.size ? held : items).push({ type: "message", role: message.role, content: inputParts(message.content) });
    }
    if (reasoning) before = createHash("sha256").update(JSON.stringify([before, spoken(message)])).digest("base64url");
  }
  return { items: [...items, ...held], before };
}

function toolFormats(raw: Row): ReadonlyMap<string, unknown> {
  const formats = new Map<string, unknown>();
  const visit = (tools: unknown, namespace?: string) => {
    if (!Array.isArray(tools)) return;
    for (const tool of tools) {
      if (!record(tool) || typeof tool.name !== "string") continue;
      if (tool.type === "namespace") visit(tool.tools, tool.name === "functions" ? undefined : tool.name);
      else if (tool.type === "custom" && tool.format !== undefined) formats.set(namespacedToolName(namespace, tool.name), tool.format);
    }
  };
  if (Array.isArray(raw.input)) for (const item of raw.input) if (record(item)) visit(item.tools);
  visit(raw.tools);
  return formats;
}

function requestBody(parsed: OcxParsedRequest, input: Row[]): Row {
  const { options, context: { systemPrompt, tools } } = parsed;
  const raw = record(parsed._rawBody) ? parsed._rawBody : {};
  const formats = toolFormats(raw);
  const summary = record(raw.reasoning) ? raw.reasoning.summary : undefined;
  const reasoning = { ...(options.reasoning ? { effort: options.reasoning } : {}), ...(summary != null ? { summary } : {}) };
  return {
    model: parsed._wireModelOverride ?? parsed.modelId,
    ...(systemPrompt?.length ? { instructions: systemPrompt.join("\n\n") } : {}),
    input,
    ...(tools?.length ? {
      tools: tools.map(tool => {
        const name = namespacedToolName(tool.namespace, tool.name);
        const declared = { name, ...(tool.description ? { description: tool.description } : {}) };
        return tool.freeform ? { type: "custom", ...declared, ...(formats.has(name) ? { format: formats.get(name) } : {}) }
          : { type: "function", ...declared, parameters: tool.parameters, ...(tool.strict !== undefined ? { strict: tool.strict } : {}) };
      }),
      ...(options.toolChoice !== undefined ? { tool_choice: options.toolChoice } : {}),
      ...(options.parallelToolCalls !== undefined ? { parallel_tool_calls: options.parallelToolCalls } : {}),
    } : {}),
    ...(Object.keys(reasoning).length ? { reasoning } : {}),
    ...(Array.isArray(raw.include) && raw.include.includes(ENCRYPTED_REASONING) ? { include: [ENCRYPTED_REASONING] } : {}),
    ...(record(raw.text) ? { text: raw.text } : {}),
    ...(options.promptCacheKey !== undefined ? { prompt_cache_key: options.promptCacheKey } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.topP !== undefined ? { top_p: options.topP } : {}),
    max_output_tokens: options.maxOutputTokens,
    store: false,
    stream: true,
  };
}

const settled = ["previousResponseId", "_previousResponseInputExpanded", "_replayPrefixLen", "_compactionRequest", "_portableCompaction",
  "_compactionHistoryMaxTokens", "_plaintextV2AgentMessages", "_dropForeignReasoningItemIds"] as const satisfies readonly (keyof OcxParsedRequest)[];

const requestKeys = new Set(["model", "instructions", "input", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "include", "text",
  "prompt_cache_key", "temperature", "top_p", "max_output_tokens", "store", "stream", "contextTier"]);
const messageKeys = new Set(["type", "role", "content", "phase"]);
const reasoningKeys = new Set(["type", "summary", "content", "encrypted_content"]);
const functionKeys = new Set(["type", "id", "call_id", "name", "arguments"]);
const customKeys = new Set(["type", "id", "call_id", "name", "input"]);
const outputKeys = new Set(["type", "call_id", "output"]);
const synthetic = /^\[ocx\] no tool result was recorded for /;

function effortMatches(reasoning: unknown, provider: OcxProviderConfig, modelId: string, effort: string): boolean {
  if (reasoning !== undefined && (!record(reasoning) || !closed(reasoning, new Set(["effort", "summary"])))) return false;
  const sent = record(reasoning) ? reasoning.effort : undefined;
  if (effort === "default") return sent === undefined;
  const ladder = configuredReasoningEfforts(provider, modelId);
  return sent !== undefined && sent === mapReasoningEffort(provider, modelId, effort) && (ladder === undefined || ladder.includes(effort));
}

function callInput(text: unknown): Row | undefined {
  if (typeof text !== "string") return;
  try {
    const value: unknown = JSON.parse(text || "{}");
    return record(value) ? value : undefined;
  } catch { return; }
}

const texts = (parts: unknown, type: string): string | undefined =>
  Array.isArray(parts) && parts.every(part => record(part) && part.type === type && typeof part.text === "string")
    ? parts.map(part => part.text).join("") : undefined;
const readable = (parts: unknown): boolean => Array.isArray(parts) && parts.length > 0 && parts.every(part => record(part)
  && (part.type === "input_text" && typeof part.text === "string" || part.type === "input_image" || part.type === "input_file"));

function toolListIssue(tools: unknown): string | undefined {
  if (tools === undefined) return;
  if (!Array.isArray(tools)) return "Invalid Responses tool list";
  const names = new Set<unknown>();
  for (const tool of tools) {
    if (!record(tool) || tool.type !== "function" && tool.type !== "custom" || !nonblank(tool.name) || names.has(tool.name)) {
      return "Expected distinct client tools";
    }
    names.add(tool.name);
  }
}

class HistoryCheck {
  private readonly seen = new Set<unknown>();
  private readonly pending = new Set<unknown>();
  private answering = false;
  private endsWithInput = false;

  constructor(private readonly expected: Expected) {}

  item(item: unknown): string | undefined {
    if (!record(item)) return "Invalid Responses history";
    const { type } = item;
    const output = type === "function_call_output" || type === "custom_tool_call_output";
    const input = type === "message" && item.role !== "assistant";
    if (this.pending.size && !output && (this.answering || input)) return "Missing Responses tool result";
    this.answering = output;
    this.endsWithInput = output || input;
    if (output) return this.result(item);
    if (type === "function_call" || type === "custom_tool_call") return this.call(item, type === "custom_tool_call");
    if (type === "reasoning") return this.reasoning(item);
    return type === "message" ? messageIssue(item) : "Unexpected Responses history item";
  }

  private result(item: Row): string | undefined {
    if (!closed(item, outputKeys) || !this.pending.delete(item.call_id)
      || (typeof item.output === "string" ? synthetic.test(item.output) : !readable(item.output))) return "Invalid Responses tool result";
  }

  private call(item: Row, custom: boolean): string | undefined {
    if (!closed(item, custom ? customKeys : functionKeys) || !nonblank(item.call_id) || this.seen.has(item.call_id) || !nonblank(item.name)
      || (custom ? typeof item.input !== "string" : !callInput(item.arguments))) return "Invalid Responses tool call";
    this.seen.add(item.call_id);
    this.pending.add(item.call_id);
  }

  private reasoning(item: Row): string | undefined {
    if (!closed(item, reasoningKeys) || !Array.isArray(item.summary)
      || item.content !== undefined && texts(item.content, "reasoning_text") === undefined) return "Invalid Responses reasoning";
    if (item.encrypted_content !== undefined && !this.expected.turnReasoning?.owns(item.encrypted_content)) return "Encrypted reasoning from outside this turn";
  }

  end(): string | undefined {
    if (this.pending.size) return "Missing Responses tool result";
    if (!this.endsWithInput) return "Incomplete Responses history";
  }
}

function messageIssue(item: Row): string | undefined {
  if (!closed(item, messageKeys)) return "Unexpected Responses message field";
  if (item.role === "assistant" ? texts(item.content, "output_text") === undefined
    : item.role !== "user" && item.role !== "developer" && item.role !== "system" || !readable(item.content)) return "Invalid Responses message";
}

export function checkPersistentResponsesRequest(body: unknown, expected: Expected, provider: OcxProviderConfig): string | undefined {
  if (!record(body) || body.model !== (provider.modelSuffixBracketStrip ? stripBracketedModelSuffix(expected.modelId) : expected.modelId)) {
    return "Unexpected Responses model";
  }
  if (!closed(body, requestKeys)) return "Unexpected Responses request field";
  if (body.stream !== true || body.store !== false) return "Unexpected Responses storage or stream mode";
  if (!Number.isSafeInteger(expected.maxOutputTokens) || expected.maxOutputTokens <= 0 || body.max_output_tokens !== expected.maxOutputTokens) {
    return "This provider does not keep the output limit";
  }
  if (!effortMatches(body.reasoning, provider, expected.modelId, expected.effort)) return "Unexpected Responses reasoning effort";
  if (body.include !== undefined && (!Array.isArray(body.include) || body.include.length !== 1 || body.include[0] !== ENCRYPTED_REASONING)) {
    return "Unexpected Responses output fields";
  }
  if (body.instructions !== undefined && typeof body.instructions !== "string") return "Invalid Responses instructions";
  if (body.tool_choice !== undefined && body.tool_choice !== "auto" && body.tool_choice !== "none") return "Unexpected Responses tool choice";
  const toolIssue = toolListIssue(body.tools);
  if (toolIssue) return toolIssue;
  if (!Array.isArray(body.input) || !body.input.length) return "Incomplete Responses history";
  const history = new HistoryCheck(expected);
  for (const item of body.input) {
    const issue = history.item(item);
    if (issue) return issue;
  }
  return history.end();
}

const block = (part: Row): Block => part.type === "input_text" ? { type: "text", text: part.text } : part as Block;

export function persistentResponsesView(body: Row): Row {
  const messages: ViewMessage[] = [];
  let answer: ViewMessage | undefined;
  let prose: Block | undefined;
  let results: Block[] | undefined;
  for (const item of body.input as Row[]) {
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      answer = prose = undefined;
      if (!results) messages.push({ role: "user", content: results = [] });
      results.push({ type: "tool_result", tool_use_id: item.call_id,
        content: typeof item.output === "string" ? item.output : texts(item.output, "input_text") ?? (item.output as Row[]).map(block) });
      continue;
    }
    results = undefined;
    if (item.type === "message" && item.role !== "assistant") {
      answer = prose = undefined;
      messages.push({ role: "user", content: (item.content as Row[]).map(block) });
      continue;
    }
    if (!answer) messages.push(answer = { role: "assistant", content: [] });
    if (item.type === "reasoning") {
      const text = texts(item.content, "reasoning_text");
      if (text) answer.reasoning = (answer.reasoning ?? "") + text;
    } else if (item.type === "message") {
      const text = texts(item.content, "output_text")!;
      if (prose) prose.text += text;
      else if (text.trim()) answer.content.unshift(prose = { type: "text", text });
    } else {
      answer.content.push({ type: "tool_use", id: item.call_id, name: item.name,
        input: item.type === "custom_tool_call" ? { input: item.input } : callInput(item.arguments) });
    }
  }
  const none = body.tool_choice === "none";
  const single = body.parallel_tool_calls === false;
  return {
    model: body.model,
    system: body.instructions ? [{ type: "text", text: body.instructions }] : [],
    ...(body.tools ? { tools: body.tools } : {}),
    thinking: [body.reasoning ?? null, body.text ?? null],
    ...(none || body.tools && single ? { tool_choice: { type: none ? "none" : "auto", ...(single && !none ? { disable_parallel_tool_use: true } : {}) } } : {}),
    messages,
  };
}

const replyTypes = new Set<unknown>(["message", "reasoning", "function_call", "custom_tool_call"]);

const unfinished = (item: unknown) => record(item) && item.status != null && item.status !== "completed";

class ReplyObserver {
  issue?: string;
  private cut = false;
  completed = false;
  incomplete = false;
  failed = false;
  code?: string;
  refusal = "";
  gap = false;
  readonly custom = new Set<string>();
  private output: Row[] = [];
  private held = 0;
  private part?: string;
  constructor(private readonly freeform: ReadonlySet<string>, private readonly budget: TranslatorBudget) {}

  get items(): readonly Row[] { return this.output; }

  hold(bytes: number): void {
    this.budget.chargeRetained(bytes, { kind: "retained_collectors" });
    this.held += bytes;
  }
  release(bytes = this.held): void {
    this.budget.releaseRetained(bytes, { kind: "retained_collectors" });
    this.held -= bytes;
  }
  private add(item: Row): void {
    this.hold(64 + Buffer.byteLength(JSON.stringify(item)));
    this.output.push(item);
  }

  private item(value: unknown): Row | undefined {
    if (!record(value)) return;
    // A provider that ran its own tool has acted outside the client's permissions.
    if (!replyTypes.has(value.type)) this.issue ??= "Unexpected output item from the provider";
    if (value.type === "custom_tool_call" && typeof value.name === "string") {
      if (this.freeform.has(value.name)) this.custom.add(value.name);
      else this.issue ??= "Freeform input for a tool that does not accept it";
    }
    if (value.type === "message" && Array.isArray(value.content)) {
      this.refusal ||= value.content.map(part => record(part) && part.type === "refusal" && typeof part.refusal === "string" ? part.refusal : "").join("");
    }
    return value.type === "reasoning" ? { type: "reasoning", summary: Array.isArray(value.summary) ? value.summary : [],
      ...(typeof value.encrypted_content === "string" ? { encrypted_content: value.encrypted_content } : {}) } : { type: value.type };
  }

  read(payload: Row): boolean {
    const response = record(payload.response) ? payload.response : undefined;
    switch (payload.type) {
      case "response.output_item.added": this.item(payload.item); break;
      case "response.output_item.done": {
        const item = this.item(payload.item);
        this.cut ||= unfinished(payload.item);
        if (item) this.add(item);
        break;
      }
      case "response.reasoning_summary_text.delta": {
        const part = JSON.stringify([payload.item_id, payload.summary_index]);
        this.gap = this.part !== undefined && this.part !== part;
        this.part = part;
        break;
      }
      case "response.incomplete": this.incomplete = true; break;
      case "response.completed": {
        const output: unknown[] = Array.isArray(response?.output) ? response.output : [];
        const items = output.map(value => this.item(value)).filter(item => item !== undefined);
        this.cut ||= output.some(unfinished);
        if (!this.output.length || items.some(item => item.encrypted_content !== undefined)) {
          this.release();
          this.output = [];
          for (const item of items) this.add(item);
        }
        // Some gateways send this event for every end. Only a reply without an error or a cut is complete.
        this.completed = !this.cut && (response?.status === undefined || response.status === "completed") && response?.error == null
          && !(record(response?.incomplete_details) && response.incomplete_details.reason);
        return true;
      }
    }
    const error = record(response?.error) ? response.error : payload.error;
    this.failed ||= payload.type === "error" || payload.type === "response.failed" || error != null;
    if (record(error) && typeof error.code === "string") this.code ??= error.code;
    else if (payload.type === "error" && typeof payload.code === "string") this.code ??= payload.code;
    return this.issue !== undefined;
  }
}

async function* observedPayloads(payloads: AsyncIterable<Row>, reply: ReplyObserver): AsyncGenerator<Row> {
  for await (const payload of payloads) {
    const last = reply.read(payload);
    yield payload;
    if (last) return;
  }
}

async function* replyEvents(source: AsyncIterable<AdapterEvent>, reply: ReplyObserver, expected: Expected, plain: boolean): AsyncGenerator<AdapterEvent> {
  let summary = "";
  let custom = false;
  for await (const event of source) {
    if (reply.issue) { yield persistentProtocolError(reply.issue); return; }
    if (event.type === "heartbeat") { yield event; continue; }
    if (event.type === "thinking_delta") {
      if (plain) { reply.hold(Buffer.byteLength(event.thinking)); summary += event.thinking; yield { type: "heartbeat" }; }
      else yield { type: "reasoning_raw_delta", text: (reply.gap ? "\n\n" : "") + event.thinking };
      reply.gap = false;
      continue;
    }
    if (summary && event.type !== "reasoning_raw_delta") yield { type: "reasoning_raw_delta", text: summary };
    summary = "";
    switch (event.type) {
      case "tool_call_start": {
        const name = expected.tools?.has(event.name) ? event.name : event.name.replace(".", "__");
        yield { ...event, name };
        custom = reply.custom.has(event.name);
        if (custom) yield { type: "tool_call_delta", arguments: '{"input":"' };
        break;
      }
      case "tool_call_delta": yield custom ? { ...event, arguments: JSON.stringify(event.arguments).slice(1, -1) } : event; break;
      case "tool_call_end":
        if (event.incomplete) break;
        if (custom) yield { type: "tool_call_delta", arguments: '"}' };
        yield event;
        break;
      case "error": yield reply.failed ? { ...event, ...(reply.code ? { code: reply.code } : {}) } : persistentProtocolError("Invalid Responses stream", event.usage); return;
      case "incomplete":
        if (!reply.incomplete) yield persistentProtocolError("The stream ended without a confirmed response", event.usage);
        else if (event.reason === "content_filter") yield { type: "done", stopReason: "content_filter", usage: event.usage };
        else yield { type: "incomplete", reason: event.reason, retryable: false, usage: event.usage };
        return;
      case "done":
        if (!reply.completed) { yield persistentProtocolError("The stream ended without a confirmed response", event.usage); return; }
        if (reply.refusal) yield { type: "text_delta", text: reply.refusal };
        yield { type: "done", usage: event.usage, stopReason: reply.refusal ? "content_filter" : "end_turn" };
        return;
      default: yield event;
    }
  }
}

async function* keptReasoning(source: AsyncIterable<AdapterEvent>, reply: ReplyObserver, reasoning: TurnReasoning, before: string): AsyncGenerator<AdapterEvent> {
  const calls: string[] = [];
  let text = "";
  for await (const event of source) {
    if (event.type === "text_delta") text += event.text;
    else if (event.type === "tool_call_start") calls.push(event.id);
    else if (event.type === "done" && (event.stopReason === "end_turn" || event.stopReason === "tool_use")) reasoning.keep(calls, text, reply.items, before);
    yield event;
  }
}

export function persistentResponsesAdapter(create: (provider: OcxProviderConfig) => ProviderAdapter, provider: OcxProviderConfig): ProviderAdapter {
  const ordinary = create({ ...provider, modelPreferHostedTools: undefined, webSearchBridge: undefined, xaiResponsesXSearch: undefined });
  const { passthrough: _relay, parseResponse: _json, ...adapter } = ordinary as ProviderAdapter & { passthrough?: boolean };
  const plain = provider.preserveResponsesReasoningContent === true;
  let freeform: ReadonlySet<string> = new Set();
  let before = "";
  return {
    ...adapter,
    buildRequest(parsed, incoming) {
      freeform = new Set(parsed.context.tools?.filter(tool => tool.freeform).map(tool => namespacedToolName(tool.namespace, tool.name)));
      const input = conversation(parsed, plain);
      before = input.before;
      const written: OcxParsedRequest = { ...parsed, stream: true, options: { ...parsed.options, toolChoice: undefined }, _rawBody: requestBody(parsed, input.items) };
      for (const key of settled) delete written[key];
      return ordinary.buildRequest(written, incoming);
    },
    async *parseStream(response, budget, _tier, context) {
      const expected = context?.providerPersistent;
      if (!expected) { yield persistentProtocolError("Missing Persistent turn"); return; }
      const reply = new ReplyObserver(freeform, budget);
      try {
        const events = translateZedOpenAiStream(response.body, budget, body => observedPayloads(responsesPayloads(body, budget, () => { reply.issue ??= "Malformed Responses stream frame"; }), reply));
        const confirmed = confirmedPersistentTools(checkedEvents(replyEvents(events, reply, expected, plain), expected), budget, expected.toolFailure);
        yield* expected.turnReasoning && !plain ? keptReasoning(confirmed, reply, expected.turnReasoning, before) : confirmed;
      } finally { reply.release(); }
    },
  };
}
