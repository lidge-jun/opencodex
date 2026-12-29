import { countCjk, estimateTokens, estimateTokensFromCharacterCounts } from "../../lib/token-estimate";
import { KIRO_MODEL_CONTEXT_WINDOWS, normalizeKiroModelId } from "../../providers/kiro-models";
import { kiroObservedContextWindow } from "../../providers/kiro-model-catalog";
import { modelRecordValue } from "../../reasoning-effort";
import { sniffImageDimensions } from "../anthropic-image-guard";
import type { KiroImage } from "../kiro-images";
import type {
  OcxContentPart,
  OcxMessage,
  OcxParsedRequest,
} from "../../types";
import type { KiroHistoryEntry } from "./wire";

export function userContentText(content: string | OcxContentPart[]): string {
  if (typeof content === "string") return content;
  // A document carries its own marker: dropping it built an empty user turn that Kiro rejects.
  return content.map(p => (p.type === "text" || p.type === "document" ? p.text : "")).filter(Boolean).join("\n");
}

export function usageContentText(content: string | OcxContentPart[]): string {
  if (typeof content === "string") return content;
  return content
    .map(p => {
      if (p.type === "text" || p.type === "document") return p.text;
      if (p.type === "image") return `[image:${p.detail ?? "auto"}]`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}
export function serializeForUsage(value: unknown): string {
  try { return JSON.stringify(value); } catch { return String(value); }
}
export function currentTurnUsageMessages(messages: OcxMessage[]): OcxMessage[] {
  return messages.slice(messages.map(m => m.role).lastIndexOf("assistant") + 1).filter(m => m.role !== "assistant");
}
export function kiroPayloadMessages(parsed: OcxParsedRequest): OcxMessage[] {
  return parsed.context.messages;
}

export function messageUsageText(msg: OcxMessage): string {
  switch (msg.role) {
    case "user":
    case "developer":
      return usageContentText(msg.content);
    case "toolResult":
      return [
        msg.toolName,
        msg.toolCallId,
        msg.isError ? "error" : "success",
        usageContentText(msg.content),
      ].filter(Boolean).join("\n");
    case "assistant":
      return "";
  }
}

export function messageLogText(msg: OcxMessage): string {
  if (msg.role !== "assistant") return messageUsageText(msg);
  return msg.content.map(part => {
    if (part.type === "text") return part.text;
    if (part.type === "toolCall") return [part.name, part.id, serializeForUsage(part.arguments)].join("\n");
    return part.thinking;
  }).filter(Boolean).join("\n");
}

export function estimateKiroImageTokens(image: KiroImage): number {
  const dimensions = sniffImageDimensions(image.source.bytes);
  if (dimensions) {
    return Math.max(256, Math.ceil(dimensions.width * dimensions.height / 750));
  }
  const decodedBytes = Math.floor(image.source.bytes.length * 3 / 4);
  return Math.max(256, Math.ceil(decodedBytes / 512));
}

export function estimateKiroTokens(text: string, modelId?: string): number {
  return estimateTokens(text, modelId ? `kiro/${modelId}` : "kiro");
}

/** The wire and shared estimates use the same UTF-16 CJK buckets. */
export const kiroCjkCount = countCjk;

/** Token estimate for walked payload text, with the wire expansion applied to the Latin portion only. */
export function estimateKiroWireTokens(text: string, modelId: string): number {
  if (!text) return 0;
  const cjk = kiroCjkCount(text);
  if (cjk === 0) return Math.ceil(estimateKiroTokens(text, modelId) * KIRO_LATIN_WIRE_EXPANSION);
  const prefixedModelId = `kiro/${modelId}`;
  const latinTokens = estimateTokensFromCharacterCounts(text.length - cjk, 0, prefixedModelId);
  const cjkTokens = estimateTokensFromCharacterCounts(0, cjk, prefixedModelId);
  return Math.ceil(latinTokens * KIRO_LATIN_WIRE_EXPANSION + cjkTokens);
}

/** Structural cost of one conversation entry, in tokens. */
export const KIRO_ENTRY_FRAMING_TOKENS = 27;

/** Multiplier reconciling the LATIN text estimate with what the wire charges for that same text. */
export const KIRO_LATIN_WIRE_EXPANSION = 1.2;

export function estimateKiroPayloadInputTokens(payload: Record<string, unknown>, modelId: string): number {
  const conversationState = (payload as {
    conversationState?: {
      history?: KiroHistoryEntry[];
      currentMessage?: KiroHistoryEntry;
    };
  }).conversationState;
  if (!conversationState) return 0;

  const parts: string[] = [];
  let imageTokens = 0;
  const entries = [
    ...(conversationState.history ?? []),
    ...(conversationState.currentMessage ? [conversationState.currentMessage] : []),
  ];
  for (const entry of entries) {
    const user = entry.userInputMessage;
    if (user) {
      if (user.content) parts.push(user.content);
      for (const image of user.images ?? []) imageTokens += estimateKiroImageTokens(image);
      const context = user.userInputMessageContext;
      if (context?.tools?.length) parts.push(serializeForUsage(context.tools));
      if (context?.toolResults?.length) parts.push(serializeForUsage(context.toolResults));
    }
    const assistant = entry.assistantResponseMessage;
    if (assistant) {
      if (assistant.content) parts.push(assistant.content);
      if (assistant.toolUses?.length) parts.push(serializeForUsage(assistant.toolUses));
    }
  }
  return estimateKiroWireTokens(parts.join("\n"), modelId)
    + imageTokens
    + entries.length * KIRO_ENTRY_FRAMING_TOKENS;
}

export function shouldCountStablePromptOverhead(parsed: OcxParsedRequest): boolean {
  return !parsed.previousResponseId && !parsed.context.messages.some(m => m.role === "assistant");
}

export function estimateKiroInputTokens(parsed: OcxParsedRequest): number {
  const parts = currentTurnUsageMessages(parsed.context.messages)
    .map(messageUsageText)
    .filter(Boolean);

  if (shouldCountStablePromptOverhead(parsed)) {
    if (parsed.context.systemPrompt?.length) parts.push(...parsed.context.systemPrompt);
    if (parsed.context.tools?.length) parts.push(serializeForUsage(parsed.context.tools));
  }

  return estimateKiroTokens(parts.join("\n"), parsed.modelId);
}

export function estimateKiroLogInputTokens(parsed: OcxParsedRequest): number {
  const parts = parsed.context.messages.map(messageLogText).filter(Boolean);
  if (parsed.context.systemPrompt?.length) parts.push(...parsed.context.systemPrompt);
  if (parsed.context.tools?.length) parts.push(serializeForUsage(parsed.context.tools));
  return Math.max(estimateKiroInputTokens(parsed), estimateKiroTokens(parts.join("\n"), parsed.modelId));
}

export function kiroUpstreamContextWindow(modelId: string | undefined): number | undefined {
  if (!modelId) return undefined;
  const normalizedModelId = normalizeKiroModelId(modelId);
  if (normalizedModelId === "auto") return undefined;
  const window = kiroObservedContextWindow(modelId)
    ?? modelRecordValue(KIRO_MODEL_CONTEXT_WINDOWS, modelId)
    ?? modelRecordValue(KIRO_MODEL_CONTEXT_WINDOWS, normalizedModelId);
  return typeof window === "number" && Number.isFinite(window) && window > 0 ? window : undefined;
}
