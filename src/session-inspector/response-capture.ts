/**
 * Zero-overhead-when-disabled response capture for Session Inspector.
 *
 * Taps streaming SSE and non-streaming JSON responses across Anthropic Messages,
 * OpenAI Responses, and OpenAI Chat Completions so every captured turn — including
 * the final turn of a session — records the model's thinking, assistant text, and
 * tool calls without blocking or buffering client delivery.
 */
import { createHash } from "node:crypto";
import { redactSecretString } from "../lib/redact";
import type { PromptBlock, PromptSectionHeading } from "./types";

export type ResponseCaptureProtocol = "anthropic" | "openai-responses" | "openai-chat";

const MAX_RESPONSE_BLOCK_CHARS = 200_000;
/** Collected past the limit, so a credential that crosses it is still recognized as a whole. */
const REDACTION_MARGIN_CHARS = 4_096;
const MAX_SSE_BUFFER_CHARS = 512_000;

interface RawResponseItem {
  kind: "thinking" | "assistant" | "tool-call";
  label: string;
  text: string;
  toolName?: string;
  toolCallId?: string;
}

function sha256Short(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function estimateTokens(text: string): number {
  return text ? Math.max(1, Math.ceil(text.length / 4)) : 0;
}

function makePreview(text: string, maxLen = 140): string {
  const lines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0 && !/^<\/?[a-zA-Z][\w:.-]*(?:\s[^<>]*)?>$/.test(l));
  const candidate = (lines[0] ?? text).replace(/\s+/g, " ").trim();
  return candidate.length > maxLen ? `${candidate.slice(0, maxLen - 1)}…` : candidate;
}

function extractHeadings(blockId: string, text: string): PromptSectionHeading[] | undefined {
  if (text.length < 160) return undefined;
  const headings: PromptSectionHeading[] = [];
  const lines = text.split(/\r?\n/);
  let offset = 0;
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
    } else if (!inFence) {
      const m = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(trimmed);
      if (m) {
        headings.push({
          id: `${blockId}-h-${headings.length}`,
          level: m[1]!.length as 1 | 2 | 3,
          title: m[2]!.trim().slice(0, 96),
          charOffset: offset,
          estimatedTokens: 0,
        });
        if (headings.length >= 24) break;
      }
    }
    offset += line.length + 1;
  }
  if (headings.length === 0) return undefined;
  for (let i = 0; i < headings.length; i++) {
    const end = i + 1 < headings.length ? headings[i + 1]!.charOffset : text.length;
    headings[i]!.estimatedTokens = estimateTokens(text.slice(headings[i]!.charOffset, end));
  }
  return headings;
}

function formatToolArgs(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return String(raw);
  }
}

function finalizeItemsToBlocks(items: RawResponseItem[], redact: boolean): PromptBlock[] {
  const blocks: PromptBlock[] = [];
  let cumulative = 0;
  for (const item of items) {
    const rawText = item.text.trim();
    if (!rawText && item.kind !== "tool-call") continue;
    let text = redact ? redactSecretString(rawText) : rawText;
    let truncated = false;
    // A stream that filled the margin may end inside a credential, so its last characters are never kept.
    const limit = item.text.length >= MAX_RESPONSE_BLOCK_CHARS + REDACTION_MARGIN_CHARS
      ? Math.min(MAX_RESPONSE_BLOCK_CHARS, Math.max(0, text.length - REDACTION_MARGIN_CHARS))
      : MAX_RESPONSE_BLOCK_CHARS;
    if (text.length > limit) {
      text = `${text.slice(0, limit)}\n… [truncated ${text.length - limit} chars]`;
      truncated = true;
    }
    const idx = blocks.length;
    const id = `resp-${idx}`;
    const est = estimateTokens(text || item.toolName || item.label);
    cumulative += est;
    const contentHash = sha256Short(`${item.kind}:${item.toolName ?? ""}:${text}`);
    const headings = item.kind === "assistant" ? extractHeadings(id, text) : undefined;
    blocks.push({
      id,
      index: idx,
      section: "response",
      sectionIndex: idx,
      kind: item.kind,
      role: "assistant",
      label: item.label,
      ...(item.toolName ? { toolName: item.toolName } : {}),
      ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
      text: text || "{}",
      preview: item.kind === "tool-call"
        ? `${item.toolName ?? "tool"}(${makePreview(text, 80)})`
        : makePreview(text),
      ...(headings ? { headings } : {}),
      estimatedTokens: est,
      cumulativeEstimatedTokens: cumulative,
      contentHash,
      wireHash: contentHash,
      ...(truncated ? { truncated: true } : {}),
    });
  }
  return blocks;
}

function asRec(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function extractTextFromResponsesContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    const rec = asRec(part);
    if (!rec) continue;
    if (typeof rec.text === "string") parts.push(rec.text);
    else if (typeof rec.refusal === "string") parts.push(rec.refusal);
  }
  return parts.join("\n");
}

function extractResponsesOutputItems(output: unknown): RawResponseItem[] {
  if (!Array.isArray(output)) return [];
  const items: RawResponseItem[] = [];
  for (const entry of output) {
    const rec = asRec(entry);
    if (!rec) continue;
    const type = typeof rec.type === "string" ? rec.type : "";
    if (type === "reasoning") {
      const summaryText = extractTextFromResponsesContent(rec.summary);
      const bodyText = extractTextFromResponsesContent(rec.content);
      const combined = [summaryText, bodyText].filter(Boolean).join("\n\n").trim();
      if (combined) {
        items.push({ kind: "thinking", label: "Thinking", text: combined });
      }
      continue;
    }
    if (type === "message") {
      const text = extractTextFromResponsesContent(rec.content);
      if (text.trim()) {
        items.push({ kind: "assistant", label: "Assistant", text });
      }
      continue;
    }
    if (type === "function_call" || type === "custom_tool_call" || type === "mcp_call") {
      const name = typeof rec.name === "string" && rec.name ? rec.name : type;
      const callId = typeof rec.call_id === "string" ? rec.call_id : typeof rec.id === "string" ? rec.id : undefined;
      const args = formatToolArgs(rec.arguments ?? rec.input);
      items.push({
        kind: "tool-call",
        label: `Tool Call: ${name}`,
        toolName: name,
        ...(callId ? { toolCallId: callId } : {}),
        text: args,
      });
      continue;
    }
    if (type === "web_search_call" || type === "file_search_call" || type === "code_interpreter_call") {
      const callId = typeof rec.id === "string" ? rec.id : undefined;
      const args = formatToolArgs(rec.action ?? rec.queries ?? rec.code ?? rec.status);
      items.push({
        kind: "tool-call",
        label: `Tool Call: ${type}`,
        toolName: type,
        ...(callId ? { toolCallId: callId } : {}),
        text: args,
      });
    }
  }
  return items;
}

export function extractResponseIdFromJson(
  raw: unknown,
  protocol: ResponseCaptureProtocol,
): string | undefined {
  const rec = asRec(raw);
  if (!rec) return undefined;
  if (protocol === "anthropic") {
    return typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : undefined;
  }
  if (protocol === "openai-responses") {
    const root = asRec(rec.response) ?? rec;
    return typeof root.id === "string" && root.id.trim() ? root.id.trim() : undefined;
  }
  return undefined;
}

export function parseResponseJsonToBlocks(
  raw: unknown,
  protocol: ResponseCaptureProtocol,
  redact = true,
): PromptBlock[] {
  const rec = asRec(raw);
  if (!rec) return [];
  const items: RawResponseItem[] = [];

  if (protocol === "anthropic") {
    const content = Array.isArray(rec.content) ? rec.content : [];
    for (const part of content) {
      const p = asRec(part);
      if (!p) continue;
      const type = typeof p.type === "string" ? p.type : "";
      if (type === "thinking" && typeof p.thinking === "string") {
        items.push({ kind: "thinking", label: "Thinking", text: p.thinking });
      } else if (type === "text" && typeof p.text === "string") {
        items.push({ kind: "assistant", label: "Assistant", text: p.text });
      } else if (type === "tool_use" || type === "server_tool_use") {
        const name = typeof p.name === "string" && p.name ? p.name : "tool";
        const id = typeof p.id === "string" ? p.id : undefined;
        items.push({
          kind: "tool-call",
          label: `Tool Call: ${name}`,
          toolName: name,
          ...(id ? { toolCallId: id } : {}),
          text: formatToolArgs(p.input),
        });
      }
    }
    return finalizeItemsToBlocks(items, redact);
  }

  if (protocol === "openai-responses") {
    const root = asRec(rec.response) ?? rec;
    const extracted = extractResponsesOutputItems(root.output);
    if (extracted.length === 0 && typeof root.output_text === "string" && root.output_text.trim()) {
      extracted.push({ kind: "assistant", label: "Assistant", text: root.output_text });
    }
    return finalizeItemsToBlocks(extracted, redact);
  }

  // openai-chat
  const choices = Array.isArray(rec.choices) ? rec.choices : [];
  const first = asRec(choices[0]);
  const message = asRec(first?.message);
  if (message) {
    const reasoning = typeof message.reasoning_content === "string"
      ? message.reasoning_content
      : typeof message.reasoning === "string" ? message.reasoning : "";
    if (reasoning.trim()) {
      items.push({ kind: "thinking", label: "Thinking", text: reasoning });
    }
    if (typeof message.content === "string" && message.content.trim()) {
      items.push({ kind: "assistant", label: "Assistant", text: message.content });
    } else if (Array.isArray(message.content)) {
      const joined = extractTextFromResponsesContent(message.content);
      if (joined.trim()) items.push({ kind: "assistant", label: "Assistant", text: joined });
    }
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    for (const tc of toolCalls) {
      const t = asRec(tc);
      const fn = asRec(t?.function);
      const name = typeof fn?.name === "string" && fn.name ? fn.name : "tool";
      const id = typeof t?.id === "string" ? t.id : undefined;
      items.push({
        kind: "tool-call",
        label: `Tool Call: ${name}`,
        toolName: name,
        ...(id ? { toolCallId: id } : {}),
        text: formatToolArgs(fn?.arguments),
      });
    }
  }
  return finalizeItemsToBlocks(items, redact);
}

/** Incremental SSE frame accumulator across Anthropic, OpenAI Responses, and Chat Completions. */
export class SseResponseAccumulator {
  private readonly protocol: ResponseCaptureProtocol;
  private buffer = "";
  private droppingFrame = false;
  private totalChars = 0;
  private upstreamResponseId?: string;

  // Anthropic indexed blocks
  private readonly anthropicBlocks = new Map<number, RawResponseItem>();

  // OpenAI Chat state
  private chatReasoning = "";
  private chatText = "";
  private readonly chatToolCalls = new Map<number, { name: string; id?: string; args: string }>();

  // OpenAI Responses state
  private responsesFinalOutput: unknown[] | null = null;
  private readonly responsesItems = new Map<string, RawResponseItem>();
  private readonly responsesItemOrder: string[] = [];
  private readonly itemKeys = new Map<number, string>();
  private responsesFallbackThinking = "";
  private responsesFallbackText = "";

  constructor(protocol: ResponseCaptureProtocol) {
    this.protocol = protocol;
  }

  push(chunk: string): void {
    if (!chunk) return;
    // A single transport chunk can contain many complete events. Limit only the
    // incomplete frame, otherwise a large read could erase message_start and its ID.
    this.buffer += chunk;
    const separator = /\r?\n\r?\n/g;
    let offset = 0;
    for (let match; (match = separator.exec(this.buffer));) {
      if (!this.droppingFrame && match.index - offset <= MAX_SSE_BUFFER_CHARS) {
        this.processFrame(this.buffer.slice(offset, match.index));
      }
      this.droppingFrame = false;
      offset = separator.lastIndex;
    }
    this.buffer = this.buffer.slice(offset);
    if (this.buffer.length > MAX_SSE_BUFFER_CHARS) this.droppingFrame = true;
    if (this.droppingFrame) this.buffer = this.buffer.slice(-3); // A CRLF separator can span reads.
  }

  getUpstreamResponseId(): string | undefined {
    return this.upstreamResponseId;
  }

  finish(redact = true): PromptBlock[] {
    if (!this.droppingFrame && this.buffer.trim()) {
      this.processFrame(this.buffer);
      this.buffer = "";
    }

    if (this.protocol === "anthropic") {
      const ordered = [...this.anthropicBlocks.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, item]) => (
          item.kind === "tool-call" ? { ...item, text: formatToolArgs(item.text) } : item
        ));
      return finalizeItemsToBlocks(ordered, redact);
    }

    if (this.protocol === "openai-responses") {
      if (this.responsesFinalOutput && this.responsesFinalOutput.length > 0) {
        return finalizeItemsToBlocks(extractResponsesOutputItems(this.responsesFinalOutput), redact);
      }
      const items: RawResponseItem[] = [];
      if (this.responsesItemOrder.length > 0) {
        for (const id of this.responsesItemOrder) {
          const item = this.responsesItems.get(id);
          if (!item) continue;
          items.push(item.kind === "tool-call" ? { ...item, text: formatToolArgs(item.text) } : item);
        }
      } else {
        if (this.responsesFallbackThinking.trim()) {
          items.push({ kind: "thinking", label: "Thinking", text: this.responsesFallbackThinking });
        }
        if (this.responsesFallbackText.trim()) {
          items.push({ kind: "assistant", label: "Assistant", text: this.responsesFallbackText });
        }
      }
      return finalizeItemsToBlocks(items, redact);
    }

    // openai-chat
    const items: RawResponseItem[] = [];
    if (this.chatReasoning.trim()) {
      items.push({ kind: "thinking", label: "Thinking", text: this.chatReasoning });
    }
    if (this.chatText.trim()) {
      items.push({ kind: "assistant", label: "Assistant", text: this.chatText });
    }
    const calls = [...this.chatToolCalls.entries()].sort((a, b) => a[0] - b[0]);
    for (const [, tc] of calls) {
      items.push({
        kind: "tool-call",
        label: `Tool Call: ${tc.name || "tool"}`,
        toolName: tc.name || "tool",
        ...(tc.id ? { toolCallId: tc.id } : {}),
        text: formatToolArgs(tc.args),
      });
    }
    return finalizeItemsToBlocks(items, redact);
  }

  private appendBounded(cur: string, delta: string): string {
    if (!delta || this.totalChars >= MAX_RESPONSE_BLOCK_CHARS * 4) return cur;
    this.totalChars += delta.length;
    return cur + delta.slice(0, Math.max(0, MAX_RESPONSE_BLOCK_CHARS + REDACTION_MARGIN_CHARS - cur.length));
  }

  private processFrame(frame: string): void {
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join("\n").trim();
    if (!rawData || rawData === "[DONE]") return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }
    const rec = asRec(parsed);
    if (!rec) return;

    if (this.protocol === "anthropic") {
      this.handleAnthropicEvent(rec);
    } else if (this.protocol === "openai-responses") {
      this.handleResponsesEvent(rec);
    } else {
      this.handleChatEvent(rec);
    }
  }

  private handleAnthropicEvent(rec: Record<string, unknown>): void {
    const type = typeof rec.type === "string" ? rec.type : "";
    const idx = typeof rec.index === "number" ? rec.index : 0;

    if (type === "message_start") {
      const msg = asRec(rec.message);
      if (typeof msg?.id === "string" && msg.id.trim()) {
        this.upstreamResponseId = msg.id.trim();
      }
      return;
    }

    if (type === "content_block_start") {
      const cb = asRec(rec.content_block);
      if (!cb) return;
      const cbType = typeof cb.type === "string" ? cb.type : "";
      if (cbType === "thinking") {
        this.anthropicBlocks.set(idx, {
          kind: "thinking",
          label: "Thinking",
          text: typeof cb.thinking === "string" ? cb.thinking : "",
        });
      } else if (cbType === "text") {
        this.anthropicBlocks.set(idx, {
          kind: "assistant",
          label: "Assistant",
          text: typeof cb.text === "string" ? cb.text : "",
        });
      } else if (cbType === "tool_use" || cbType === "server_tool_use") {
        const name = typeof cb.name === "string" && cb.name ? cb.name : "tool";
        const id = typeof cb.id === "string" ? cb.id : undefined;
        const initialInput = cb.input && typeof cb.input === "object" && Object.keys(cb.input).length > 0
          ? JSON.stringify(cb.input)
          : "";
        this.anthropicBlocks.set(idx, {
          kind: "tool-call",
          label: `Tool Call: ${name}`,
          toolName: name,
          ...(id ? { toolCallId: id } : {}),
          text: initialInput,
        });
      }
      return;
    }

    if (type === "content_block_delta") {
      const delta = asRec(rec.delta);
      if (!delta) return;
      const dType = typeof delta.type === "string" ? delta.type : "";
      let item = this.anthropicBlocks.get(idx);
      if (!item) {
        item = {
          kind: dType === "thinking_delta" ? "thinking" : dType === "input_json_delta" ? "tool-call" : "assistant",
          label: dType === "thinking_delta" ? "Thinking" : dType === "input_json_delta" ? "Tool Call" : "Assistant",
          text: "",
        };
        this.anthropicBlocks.set(idx, item);
      }
      if (dType === "thinking_delta" && typeof delta.thinking === "string") {
        item.text = this.appendBounded(item.text, delta.thinking);
      } else if (dType === "text_delta" && typeof delta.text === "string") {
        item.text = this.appendBounded(item.text, delta.text);
      } else if (dType === "input_json_delta" && typeof delta.partial_json === "string") {
        item.text = this.appendBounded(item.text, delta.partial_json);
      }
    }
  }

  private ensureResponsesItem(key: string, factory: () => RawResponseItem): RawResponseItem {
    let item = this.responsesItems.get(key);
    if (!item) {
      item = factory();
      this.responsesItems.set(key, item);
      this.responsesItemOrder.push(key);
    }
    return item;
  }

  private handleResponsesEvent(rec: Record<string, unknown>): void {
    const type = typeof rec.type === "string" ? rec.type : "";

    if (type === "response.created" || type === "response.completed" || type === "response.incomplete") {
      const resp = asRec(rec.response);
      if (typeof resp?.id === "string" && resp.id.trim()) {
        this.upstreamResponseId = resp.id.trim();
      }
      if ((type === "response.completed" || type === "response.incomplete")
        && resp && Array.isArray(resp.output) && resp.output.length > 0) {
        this.responsesFinalOutput = resp.output;
      }
      return;
    }

    const index = typeof rec.output_index === "number" ? rec.output_index : undefined;
    const itemKey = (id: unknown) => {
      const explicit = typeof id === "string" && id ? id : undefined;
      if (index === undefined) return explicit;
      const key = this.itemKeys.get(index) ?? explicit ?? "idx-" + index;
      this.itemKeys.set(index, key);
      return key;
    };

    if (type === "response.output_item.added" || type === "response.output_item.done") {
      const item = asRec(rec.item);
      if (!item) return;
      const key = itemKey(item.id) ?? "idx-" + this.responsesItemOrder.length;
      const itemType = typeof item.type === "string" ? item.type : "";
      if (itemType === "reasoning") {
        const extracted = extractResponsesOutputItems([item])[0];
        const slot = this.ensureResponsesItem(key, () => ({ kind: "thinking", label: "Thinking", text: "" }));
        if (extracted?.text) slot.text = extracted.text;
      } else if (itemType === "message") {
        const extracted = extractResponsesOutputItems([item])[0];
        const slot = this.ensureResponsesItem(key, () => ({ kind: "assistant", label: "Assistant", text: "" }));
        if (extracted?.text) slot.text = extracted.text;
      } else if (itemType === "function_call" || itemType === "custom_tool_call" || itemType === "mcp_call") {
        const name = typeof item.name === "string" && item.name ? item.name : itemType;
        const callId = typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : undefined;
        const slot = this.ensureResponsesItem(key, () => ({
          kind: "tool-call",
          label: `Tool Call: ${name}`,
          toolName: name,
          ...(callId ? { toolCallId: callId } : {}),
          text: "",
        }));
        slot.toolName = name;
        slot.label = `Tool Call: ${name}`;
        if (callId) slot.toolCallId = callId;
        const rawArgs = item.arguments ?? item.input;
        if (typeof rawArgs === "string" && rawArgs.length > slot.text.length) {
          slot.text = rawArgs;
        }
      }
      return;
    }

    if (type === "response.output_text.delta" && typeof rec.delta === "string") {
      const key = itemKey(rec.item_id);
      if (key) {
        const slot = this.ensureResponsesItem(key, () => ({ kind: "assistant", label: "Assistant", text: "" }));
        slot.text = this.appendBounded(slot.text, rec.delta);
      } else {
        this.responsesFallbackText = this.appendBounded(this.responsesFallbackText, rec.delta);
      }
      return;
    }

    if ((type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") && typeof rec.delta === "string") {
      const key = itemKey(rec.item_id);
      if (key) {
        const slot = this.ensureResponsesItem(key, () => ({ kind: "thinking", label: "Thinking", text: "" }));
        slot.text = this.appendBounded(slot.text, rec.delta);
      } else {
        this.responsesFallbackThinking = this.appendBounded(this.responsesFallbackThinking, rec.delta);
      }
      return;
    }

    if ((type === "response.function_call_arguments.delta" || type === "response.custom_tool_call_input.delta") && typeof rec.delta === "string") {
      const key = itemKey(rec.item_id);
      if (key) {
        const slot = this.ensureResponsesItem(key, () => ({ kind: "tool-call", label: "Tool Call", text: "" }));
        slot.text = this.appendBounded(slot.text, rec.delta);
      }
    }
  }

  private handleChatEvent(rec: Record<string, unknown>): void {
    const choices = Array.isArray(rec.choices) ? rec.choices : [];
    const first = asRec(choices[0]);
    const delta = asRec(first?.delta);
    if (!delta) return;

    const reasoning = typeof delta.reasoning_content === "string"
      ? delta.reasoning_content
      : typeof delta.reasoning === "string" ? delta.reasoning : "";
    if (reasoning) this.chatReasoning = this.appendBounded(this.chatReasoning, reasoning);

    if (typeof delta.content === "string") {
      this.chatText = this.appendBounded(this.chatText, delta.content);
    }

    const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (const tc of toolCalls) {
      const t = asRec(tc);
      if (!t) continue;
      const idx = typeof t.index === "number" ? t.index : 0;
      const fn = asRec(t.function);
      const slot = this.chatToolCalls.get(idx) ?? { name: "", args: "" };
      if (typeof t.id === "string" && t.id) slot.id = t.id;
      if (typeof fn?.name === "string" && fn.name) slot.name += fn.name;
      if (typeof fn?.arguments === "string" && fn.arguments) {
        slot.args = this.appendBounded(slot.args, fn.arguments);
      }
      this.chatToolCalls.set(idx, slot);
    }
  }
}
