import { namespacedToolName, type AdapterEvent, type OcxAssistantMessage, type OcxMessage, type OcxParsedRequest, type OcxProviderConfig, type OcxUsage } from "../types";
import { persistentProtocolError } from "./anthropic-persistent";
import { isLikelyRealThoughtSignature } from "./google-antigravity-wire";
import { GEMINI_MISSING_TOOL_RESULT, toolsToGeminiFormat } from "./google-messages";
import { googleStatesEffort, googleWireTarget } from "./google-models";
import { geminiProgressLead, trimsGeminiProgressHistory } from "./google-progress-history";
import { googleStopReason } from "./google-truncation";
import { compileGoogleWireBody, googleToolNameCodec } from "./google-wire-compiler";
import { persistentToolCatalog } from "./persistent-tool-catalog";

type Expected = NonNullable<OcxParsedRequest["_providerPersistent"]>;
type Row = Record<string, unknown>;
type Block = Row & { type: string };
interface ViewMessage { role: "user" | "assistant"; content: Block[]; signatures?: Record<string, string> }

const record = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const closed = (value: Row, ...keys: string[]) => Object.keys(value).every(key => keys.includes(key) || value[key] === undefined);
const cloudCode = (provider: OcxProviderConfig) => provider.googleMode === "cloud-code-assist";

const synthetic = /^\[tool_result without adjacent tool_use: /;
const attachment = /^(?:image\/|text\/|application\/pdf$)/;

export function persistentGoogleTarget(provider: OcxProviderConfig, expected: Expected): string {
  const method = ":streamGenerateContent?alt=sse";
  return cloudCode(provider) ? provider.baseUrl.trim() + "/v1internal" + method
    : provider.baseUrl + "/v1beta/models/" + googleWireTarget(provider, expected.modelId, wireEffort(expected), false).model + method;
}

const wireEffort = (expected: Expected) => expected.effort === "default" ? undefined : expected.effort;

function thinkingMatches(thinking: unknown, model: unknown, expected: Expected, provider: OcxProviderConfig): boolean {
  if (thinking !== undefined && (!record(thinking) || !closed(thinking, "thinkingLevel", "includeThoughts"))) return false;
  const config = thinking as { thinkingLevel?: unknown; includeThoughts?: unknown } | undefined;
  const target = googleWireTarget(provider, expected.modelId, wireEffort(expected), config?.includeThoughts === true);
  return config?.thinkingLevel === target.level && (!cloudCode(provider) || model === target.model)
    && (expected.effort === "default" || googleStatesEffort(provider, expected.modelId, expected.effort));
}

function userParts(parts: Row[], typed: ReadonlySet<string>): boolean {
  return parts.every(part => {
    if (typeof part.text === "string") return closed(part, "text") && part.text.length > 0 && (!synthetic.test(part.text) || typed.has(part.text));
    const data = part.inline_data;
    return closed(part, "inline_data") && record(data) && closed(data, "mime_type", "data")
      && typeof data.mime_type === "string" && attachment.test(data.mime_type) && typeof data.data === "string";
  });
}

/** Gemini pairs only results that directly follow their calls, so a note that arrived while tools ran goes behind them. */
function persistentGoogleHistory(parsed: OcxParsedRequest): OcxParsedRequest {
  const messages: OcxMessage[] = [];
  const held: OcxMessage[] = [];
  const open = new Set<string>();
  for (const message of parsed.context.messages) {
    if (message.role === "assistant") {
      messages.push(...held.splice(0), message);
      open.clear();
      for (const part of message.content) if (part.type === "toolCall") open.add(part.id);
    } else if (message.role === "toolResult") {
      open.delete(message.toolCallId);
      messages.push(message);
      if (!open.size) messages.push(...held.splice(0));
    } else (open.size ? held : messages).push(message);
  }
  return { ...parsed, context: { ...parsed.context, messages: [...messages, ...held] } };
}

export function googleRequestSource(parsed: OcxParsedRequest): {
  catalog: OcxParsedRequest; history: OcxParsedRequest; instructions?: { parts: { text: string }[] };
} {
  if (!parsed._providerPersistent) return { catalog: parsed, history: parsed };
  const catalog = persistentToolCatalog(parsed);
  return { catalog, history: persistentGoogleHistory(catalog),
    ...(parsed._providerPersistent.independentReview ? { instructions: { parts: [{ text: (parsed.context.systemPrompt ?? []).join("\n\n") }] } } : {}) };
}

function replayedText(message: OcxAssistantMessage, model: string): string {
  const trim = trimsGeminiProgressHistory(model) && message.phase !== "final_answer" && message.content.some(part => part.type === "toolCall");
  let text = "";
  let lead = false;
  let call = false;
  for (const part of message.content) {
    if (part.type === "toolCall") call = true;
    else if (part.type === "text" && (!trim || call)) text += part.text;
    else if (part.type === "text" && !lead) {
      const first = geminiProgressLead(part.text);
      if (first !== undefined) { text += first; lead = true; }
    }
  }
  return text;
}

const spoken = (parsed: OcxParsedRequest) => parsed.context.messages.filter((message): message is OcxAssistantMessage =>
  message.role === "assistant" && message.content.some(part => part.type === "toolCall" || part.type === "text" && part.text.length > 0));

function innerRequest(body: Row, provider: OcxProviderConfig): Row | undefined {
  if (!cloudCode(provider)) return body;
  return closed(body, "model", "userAgent", "requestType", "project", "requestId", "request") && body.userAgent === "antigravity"
    && body.requestType === "agent" && nonblank(body.requestId) && nonblank(body.project) && body.project === provider.project
    && record(body.request) ? body.request : undefined;
}

function toolChoiceMatches({ toolConfig: config, tools }: Row, withoutTools: boolean): boolean {
  const forbidden = withoutTools && tools !== undefined;
  if (config === undefined) return !forbidden;
  const choice = record(config) && closed(config, "functionCallingConfig") ? config.functionCallingConfig : undefined;
  if (!record(choice) || !closed(choice, "mode")) return false;
  return choice.mode === "NONE" || (choice.mode === "VALIDATED" || choice.mode === "AUTO") && !forbidden;
}

const statesInstructions = (system: unknown): boolean => record(system) && closed(system, "parts") && Array.isArray(system.parts)
  && system.parts.length === 1 && record(system.parts[0]) && closed(system.parts[0], "text") && nonblank(system.parts[0].text);

function toolListIssue(tools: unknown): string | undefined {
  if (tools === undefined) return;
  const group = Array.isArray(tools) && tools.length === 1 ? tools[0] : undefined;
  if (!record(group) || !closed(group, "functionDeclarations") || !Array.isArray(group.functionDeclarations)) return "Expected client tools only";
  const names = new Set<unknown>();
  for (const tool of group.functionDeclarations) {
    if (!record(tool) || !closed(tool, "name", "description", "parameters") || !nonblank(tool.name) || names.has(tool.name)) return "Expected distinct client tools";
    names.add(tool.name);
  }
}

export function checkPersistentGoogleRequest(body: unknown, expected: Expected, provider: OcxProviderConfig, parsed: OcxParsedRequest): string | undefined {
  if (!record(body)) return "Invalid Gemini request";
  const request = innerRequest(body, provider);
  if (!request) return "Unexpected Antigravity envelope";
  // An unknown field could change the model, the effort or who runs a tool.
  if (!closed(request, "contents", "systemInstruction", "tools", "toolConfig", "generationConfig", ...(cloudCode(provider) ? ["sessionId"] : []))) {
    return "Unexpected Gemini request field";
  }
  const settings = request.generationConfig;
  if (!Number.isSafeInteger(expected.maxOutputTokens) || expected.maxOutputTokens <= 0 || !record(settings)
    || settings.maxOutputTokens !== expected.maxOutputTokens) return "Unexpected Gemini output limit";
  if (!closed(settings, "maxOutputTokens", "temperature", "topP", "stopSequences", "thinkingConfig", "responseMimeType", "responseJsonSchema")) {
    return "Unexpected Gemini generation setting";
  }
  if (!thinkingMatches(settings.thinkingConfig, body.model, expected, provider)) return "Unexpected Gemini model or thinking effort";
  if (!toolChoiceMatches(request, parsed.options.toolChoice === "none")) return "Unexpected Gemini tool choice";
  if (!statesInstructions(request.systemInstruction)) return "Invalid Gemini instructions";
  return toolListIssue(request.tools) ?? contentsIssue(request.contents, expected, provider, parsed);
}

function contentsIssue(contents: unknown, expected: Expected, provider: OcxProviderConfig, parsed: OcxParsedRequest): string | undefined {
  const { messages } = parsed.context;
  if (!Array.isArray(contents) || !contents.length || messages.at(-1)?.role === "assistant"
    || messages[0]?.role === "assistant") return "Incomplete Gemini history";
  const history = new HistoryCheck(cloudCode(provider) ? googleWireTarget(provider, expected.modelId, wireEffort(expected), false).model : expected.modelId, parsed);
  for (const content of contents) {
    const issue = history.content(content);
    if (issue) return issue;
  }
  return history.end(contents.at(-1).role);
}

const typedTexts = ({ context }: OcxParsedRequest) => new Set(context.messages.flatMap(message => message.role !== "user" && message.role !== "developer" ? []
  : typeof message.content === "string" ? [message.content] : message.content.flatMap(part => part.type === "text" ? [part.text] : [])));

class HistoryCheck {
  private readonly answers: OcxAssistantMessage[];
  private readonly typed: ReadonlySet<string>;
  private readonly seen = new Set<unknown>();
  private answer = 0;
  private pending: Row[] = [];

  constructor(private readonly model: string, parsed: OcxParsedRequest) {
    this.answers = spoken(parsed);
    this.typed = typedTexts(parsed);
  }

  content(content: unknown): string | undefined {
    if (!record(content) || !closed(content, "role", "parts") || !Array.isArray(content.parts) || !content.parts.length || !content.parts.every(record)) {
      return "Invalid Gemini content";
    }
    const parts = content.parts as Row[];
    if (content.role === "user") return this.input(parts);
    if (this.pending.length) return "Missing Gemini tool result";
    return content.role === "model" ? this.reply(parts) : "Unexpected Gemini role";
  }

  private input(parts: Row[]): string | undefined {
    const results = parts.filter(part => part.functionResponse !== undefined);
    if (results.length !== this.pending.length) return this.pending.length ? "Missing Gemini tool result" : "Invalid Gemini tool result";
    if (!this.pending.every((call, index) => answersCall(results[index]!, call))) return "Invalid Gemini tool result";
    if (!userParts(parts.filter(part => part.functionResponse === undefined), this.typed)) return "Invalid Gemini user history";
    this.pending = [];
  }

  private reply(parts: Row[]): string | undefined {
    let text = "";
    const calls: Row[] = [];
    for (const part of parts) {
      if (typeof part.text === "string" && closed(part, "text")) { text += part.text; continue; }
      const call = part.functionCall;
      if (!closed(part, "functionCall", "thoughtSignature") || !record(call) || !closed(call, "name", "args", "id") || !nonblank(call.name)
        || !nonblank(call.id) || this.seen.has(call.id) || !record(call.args)
        || part.thoughtSignature !== undefined && typeof part.thoughtSignature !== "string") return "Invalid Gemini tool call";
      this.seen.add(call.id);
      calls.push(call);
    }
    const source = this.answers[this.answer++];
    if (!source || text !== replayedText(source, this.model) || calls.length !== source.content.filter(part => part.type === "toolCall").length) {
      return "Invalid Gemini assistant history";
    }
    this.pending = calls;
  }

  end(lastRole: unknown): string | undefined {
    if (this.pending.length || lastRole !== "user") return "Incomplete Gemini history";
    if (this.answer !== this.answers.length) return "Invalid Gemini assistant history";
  }
}

function answersCall(part: Row, call: Row): boolean {
  const result = part.functionResponse;
  if (!closed(part, "functionResponse") || !record(result) || !closed(result, "name", "response", "id")
    || result.id !== call.id || result.name !== call.name) return false;
  const { response } = result;
  return record(response) && Object.keys(response).length === 1
    && typeof (response.result ?? response.error) === "string" && response.result !== GEMINI_MISSING_TOOL_RESULT;
}

function toolNames(parsed: OcxParsedRequest) {
  const history = parsed.context.messages.flatMap(message => message.role === "assistant"
    ? message.content.flatMap(part => part.type === "toolCall" ? [namespacedToolName(part.namespace, part.name)] : []) : []);
  return googleToolNameCodec([...(parsed.context.tools ?? []).map(tool => namespacedToolName(tool.namespace, tool.name)), ...history]);
}

export function persistentGoogleView(body: Row, parsed: OcxParsedRequest, provider: OcxProviderConfig): Row {
  const request = (cloudCode(provider) ? body.request : body) as Row;
  const names = toolNames(parsed);
  const answers = spoken(parsed);
  const recorded = parsed.context.messages.flatMap(message => message.role === "toolResult" ? [message.toolCallId] : []);
  let answer = 0;
  const messages = (request.contents as { role: string; parts: Row[] }[]).map((content): ViewMessage => {
    if (content.role === "user") {
      const blocks = content.parts.map((part): Block => {
        const result = part.functionResponse as { id: string; response: Row } | undefined;
        if (!result) return typeof part.text === "string" ? { type: "text", text: part.text } : { type: "image", source: part.inline_data };
        const failed = result.response.error !== undefined;
        return { type: "tool_result", tool_use_id: result.id, content: failed ? result.response.error : result.response.result, ...(failed ? { is_error: true } : {}) };
      });
      const results = blocks.filter(block => block.type === "tool_result")
        .sort((a, b) => recorded.indexOf(a.tool_use_id as string) - recorded.indexOf(b.tool_use_id as string));
      return { role: "user", content: blocks.map(block => block.type === "tool_result" ? results.shift()! : block) };
    }
    const text = answers[answer++]!.content.map(part => part.type === "text" ? part.text : "").join("");
    const blocks: Block[] = text.trim() ? [{ type: "text", text }] : [];
    const signatures: Record<string, string> = {};
    for (const part of content.parts) {
      const call = part.functionCall as { id: string; name: string; args: Row } | undefined;
      if (!call) continue;
      blocks.push({ type: "tool_use", id: call.id, name: names.fromWire(call.name), input: call.args });
      const signature = part.thoughtSignature as string | undefined;
      if (isLikelyRealThoughtSignature(signature)) signatures[call.id] = signature!;
    }
    return { role: "assistant", content: blocks, ...(Object.keys(signatures).length ? { signatures } : {}) };
  });
  // Claude on Antigravity has no way to forbid a call, so the adapter leaves the declarations out.
  const none = parsed.options.toolChoice === "none";
  const tools = request.tools ?? (none ? compileGoogleWireBody({ tools: toolsToGeminiFormat({ ...parsed, options: { ...parsed.options, toolChoice: undefined } }) },
    { endpointClass: provider.googleMode ?? "ai-studio" }, provider.googleToolSchemaPolicy ?? "compatible").body.tools : undefined);
  const declared = (tools as { functionDeclarations: { name: string }[] }[] | undefined)?.[0]?.functionDeclarations;
  const single = !none && parsed.options.parallelToolCalls === false;
  return {
    model: parsed.modelId,
    system: [{ type: "text", text: (request.systemInstruction as { parts: { text: string }[] }).parts[0]!.text }],
    ...(declared ? { tools: declared.map(tool => ({ ...tool, name: names.fromWire(tool.name) })) } : {}),
    thinking: [body.model ?? null, (request.generationConfig as Row).thinkingConfig ?? null],
    ...(none || declared && single ? { tool_choice: { type: none ? "none" : "auto", ...(single ? { disable_parallel_tool_use: true } : {}) } } : {}),
    messages,
  };
}

const brokenCalls = new Set(["MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL", "TOO_MANY_TOOL_CALLS", "MISSING_THOUGHT_SIGNATURE"]);

export function googlePersistentFinish(known: string | undefined, next: unknown, content: unknown): string | undefined {
  if (known !== undefined && known !== "STOP") return known;
  if (typeof next === "string" && next && next !== "FINISH_REASON_UNSPECIFIED") return next;
  const parts = record(content) && Array.isArray(content.parts) ? content.parts : [];
  return parts.some(part => record(part) && (part.functionCall !== undefined || nonblank(part.text))) ? undefined : known;
}

export function googlePersistentStop(reason: string | undefined, usage: OcxUsage | undefined): AdapterEvent {
  if (reason !== undefined && brokenCalls.has(reason)) return persistentProtocolError("Malformed tool call", usage);
  const stopReason = reason === "STOP" ? "stop" : googleStopReason(reason) ?? reason?.toLowerCase();
  return { type: "done", usage, ...(stopReason ? { stopReason } : {}) };
}

const knownParts = ["text", "thought", "thoughtSignature", "thought_signature", "extra_content", "functionCall", "inlineData", "partMetadata"];
/** Server-side work was never requested, so its result cannot be ignored. */
export function isUnknownGooglePart(part: object): boolean {
  const call = (part as Row).functionCall;
  return Object.entries(part).some(([key, value]) => value != null && !knownParts.includes(key))
    || record(call) && (call.partialArgs != null || call.willContinue === true);
}
