import type { OcxParsedRequest, OcxUsage } from "../../types";
import type { IncomingMeta } from "../base";
import { buildSystemPrompt } from "../coding-agent/protocol";
import { isReplayedSearchResult } from "../../web-search/synthetic-tool";
import { STEP_CLI_CONTINUATION_KEY, STEP_CLI_TOOL_SERVER } from "./constants";
import type { StepConversationRef } from "./session-pool";

/** Everything between "what the client sent" and "what the CLI is told". */

/** `providerState` slot carrying the conversation handle between requests. */
type StepProviderState = { [STEP_CLI_CONTINUATION_KEY]: { handle: string; sessionId: string } };

/** How long a conversation's process survives without traffic. */

export function continuationFor(ref: StepConversationRef, sessionId: string | undefined): StepProviderState | undefined {
  if (!ref) return undefined;
  return { [STEP_CLI_CONTINUATION_KEY]: { handle: ref.handle, sessionId: sessionId ?? ref.sessionId } };
}

/** The newest tool result in the request, with the call it answers. */

/** A `data:` URL split into the base64 payload and media type StepCode's image block expects. */

/** A `data:` URL split into the base64 payload and media type StepCode's image block expects. */
function parseInlineImageDataUrl(imageUrl: string): { data: string; mimeType: string } | undefined {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(imageUrl);
  if (!match) return undefined;
  return { mimeType: match[1]!, data: match[2]! };
}

/** Project a client tool result into the content blocks StepCode's SDK tool accepts. */

/** Project a client tool result into the content blocks StepCode's SDK tool accepts. */
export function projectToolResultContent(
  raw: string | readonly unknown[],
): Array<Record<string, unknown>> {
  if (typeof raw === "string") return raw.length > 0 ? [{ type: "text", text: raw }] : [];
  const blocks: Array<Record<string, unknown>> = [];
  const notes: string[] = [];
  for (const part of raw) {
    const block = asRecord(part);
    if (block.type === "text" && typeof block.text === "string") {
      blocks.push({ type: "text", text: block.text });
      continue;
    }
    if (block.type === "image" && typeof block.imageUrl === "string") {
      const inline = parseInlineImageDataUrl(block.imageUrl);
      if (inline) {
        blocks.push({ type: "image", data: inline.data, mimeType: inline.mimeType });
        continue;
      }
      notes.push(`an image at ${block.imageUrl} could not be inlined; fetch it yourself if you need it`);
      continue;
    }
    notes.push(`a ${typeof block.type === "string" ? block.type : "unknown"} result part was dropped`);
  }
  for (const note of notes) blocks.push({ type: "text", text: note });
  if (blocks.length === 0) {
    return [{ type: "text", text: "the tool returned no readable content" }];
  }
  return blocks;
}

export function latestToolResult(
  parsed: OcxParsedRequest, callId?: string,
): { content: readonly unknown[]; isError?: boolean; toolCallId: string } | undefined {
  // The newest CURRENT result, not only the newest message: Codex records text the user steers with
  // during a tool call after the call's output, so a turn can end [toolResult, user].
  const message = latestCurrentMessage(parsed, candidate => candidate.role === "toolResult" && (!callId || candidate.toolCallId === callId));
  if (message?.role !== "toolResult") return undefined;
  return {
    content: projectToolResultContent(message.content),
    toolCallId: message.toolCallId,
    ...(message.isError ? { isError: true } : {}),
  };
}

export function toUsage(usage: Record<string, unknown>): OcxUsage | undefined {
  const input = typeof usage.input === "number" ? usage.input : undefined;
  const output = typeof usage.output === "number" ? usage.output : undefined;
  if (input === undefined && output === undefined) return undefined;
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    ...(typeof usage.cacheRead === "number" ? { cachedInputTokens: usage.cacheRead } : {}),
  };
}

/** StepCode model ids carry no provider prefix; the CLI owns its own default provider. */

/** StepCode model ids carry no provider prefix; the CLI owns its own default provider. */
export function stepModelId(modelId: string): string {
  return modelId.startsWith(`${STEP_CLI_TOOL_SERVER}/`)
    ? modelId.slice(STEP_CLI_TOOL_SERVER.length + 1)
    : modelId;
}

/** StepCode's per-query thinking control is a token budget, so an effort has to be converted. */

/** StepCode's per-query thinking control is a token budget, so an effort has to be converted. */
export function stepThinkingTokens(parsed: OcxParsedRequest): number | undefined {
  const effort = parsed.options.reasoning;
  if (typeof effort !== "string" || effort === "none") return undefined;
  const table: Record<string, number> = {
    minimal: 1_024,
    low: 4_096,
    medium: 16_384,
    high: 32_768,
    xhigh: 65_536,
    max: 65_536,
  };
  return table[effort] ?? table.high!;
}

/** Fold the caller's instructions into the one user message this hop can carry. */

/** Fold the caller's instructions into the one user message this hop can carry. */
export function composePrompt(parsed: OcxParsedRequest, userText: string): string {
  const system = buildSystemPrompt(parsed);
  return system ? `${system}\n\n${userText}` : userText;
}

/** Resolves when the client aborts, so a turn in flight does not outlive its request. */
export function abortSignal(incoming: IncomingMeta): Promise<void> {
  const signal = incoming.abortSignal;
  if (!signal) return new Promise<void>(() => undefined);
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function latestCurrentMessage(
  parsed: OcxParsedRequest,
  accept: (message: OcxParsedRequest["context"]["messages"][number]) => boolean = () => true,
) {
  const messages = parsed.context.messages;
  const start = parsed._currentInputMessageStart ?? (parsed._replayPrefixLen ? messages.length : 0);
  const cells = parsed._replayedWebSearchCells;
  const replayedIds = cells?.length ? new Set(cells.map(cell => cell.callId)) : undefined;
  for (let index = messages.length - 1; index >= start; index--) {
    const message = messages[index];
    if (!message || message.role === "developer") continue;
    if (replayedIds && isReplayedSearchResult(message, replayedIds)) continue;
    if (accept(message)) return message;
  }
}

/** The text StepCode should be asked for on this turn. */
export function pendingUserText(parsed: OcxParsedRequest): string | undefined {
  const message = latestCurrentMessage(parsed);
  if (message?.role !== "user") return undefined;
  if (!Array.isArray(message.content)) {
    return typeof message.content === "string" && /\S/.test(message.content) ? message.content : undefined;
  }
  const text = message.content.filter(part => part.type === "text").map(part => part.text).join("").trim();
  return text.length > 0 ? text : undefined;
}

/** Refuse image input the way the Qoder and Claude Code rows do. */
export function hasImageInput(parsed: OcxParsedRequest): boolean {
  return parsed.context.messages.some(message =>
    message.role !== "toolResult" && Array.isArray(message.content) && message.content.some(part => part.type === "image"),
  );
}

/** Identify the conversation this request belongs to. */
