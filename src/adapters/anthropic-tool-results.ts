import type { OcxContentPart, OcxMessage, OcxToolResultMessage } from "../types";
import type { AnthropicHistoryRules } from "./anthropic-history-rules";
import { conversationalContent, hasUnsupportedMedia, toAnthropicContentBlocks } from "./anthropic-message-content";
import type { createToolCallIdAllocator } from "./tool-call-id";

type ToolCallIds = ReturnType<typeof createToolCallIdAllocator>;

function toAnthropicToolResult(msg: OcxToolResultMessage, wireCallId: string, { persistent, keepsToolPairs: exact }: AnthropicHistoryRules): Record<string, unknown> {
  if (persistent && msg.containsEncryptedContent) throw new Error("Persistent tool result contains opaque output");
  let content: string | unknown[];
  if (typeof msg.content === "string") {
    content = msg.content || (exact ? [] : "(empty tool output)");
  } else {
    if (persistent && hasUnsupportedMedia(msg.content)) {
      throw new Error("Persistent tool result contains unsupported media");
    }
    const parts = toAnthropicContentBlocks(msg.content as OcxContentPart[]);
    content = parts.length > 0 || exact ? parts : "(empty tool output)";
  }
  return {
    type: "tool_result",
    tool_use_id: wireCallId,
    content,
    ...(msg.isError ? { is_error: true } : {}),
  };
}

function orphanToolResultText(msg: OcxToolResultMessage): string {
  const label = msg.toolName ? `${msg.toolName} (${msg.toolCallId})` : msg.toolCallId;
  const content = typeof msg.content === "string"
    ? msg.content
    : JSON.stringify(msg.content);
  return `[tool_result without adjacent tool_use: ${label}]\n${content}`;
}

export function orphanToolResultContent(msg: OcxToolResultMessage): string | unknown[] {
  if (typeof msg.content === "string" || !msg.content.some(p => p.type === "image" || p.type === "audio")) {
    return orphanToolResultText(msg);
  }
  const label = msg.toolName ? `${msg.toolName} (${msg.toolCallId})` : msg.toolCallId;
  return [
    { type: "text", text: `[tool_result without adjacent tool_use: ${label}]` },
    ...toAnthropicContentBlocks(msg.content),
  ];
}

/** Codex can record a hook note between a call and that call's own result. */
function toolResultsEnd(history: readonly OcxMessage[], start: number, toolUseIds: readonly string[], callIds: ToolCallIds): number {
  const awaited = new Set(toolUseIds);
  let end = start;
  for (let k = start; k < history.length; k++) {
    const next = history[k];
    if (next.role === "developer") continue;
    if (next.role !== "toolResult") break;
    const id = callIds.lookup(next.toolCallId);
    if ((id !== undefined && awaited.delete(id)) || k === end) end = k + 1;
  }
  return end;
}

export function pairedToolResults(
  history: readonly OcxMessage[],
  start: number,
  toolUseIds: readonly string[],
  callIds: ToolCallIds,
  rules: AnthropicHistoryRules,
): { messages: unknown[]; end: number; pairedIds: string[] } {
  const requiredIds = new Set(toolUseIds);
  const resultBlocks: Record<string, unknown>[] = [];
  const orphanBlocks: unknown[] = [];
  const pairedIds: string[] = [];
  const seen = new Set<string>();
  const end = toolResultsEnd(history, start, toolUseIds, callIds);
  const deferred: unknown[] = [];
  for (let j = start; j < end; j++) {
    const tr = history[j];
    if (tr.role !== "toolResult") {
      if (tr.role === "developer") deferred.push({ role: "user", content: conversationalContent(tr.content, rules.persistent) });
      continue;
    }
    const wireResultId = callIds.lookup(tr.toolCallId);
    if (wireResultId !== undefined && requiredIds.has(wireResultId) && !seen.has(wireResultId)) {
      pairedIds.push(tr.toolCallId);
      resultBlocks.push(toAnthropicToolResult(tr, wireResultId, rules));
      seen.add(wireResultId);
    } else {
      rules.refuseToolResult("duplicated or unpaired");
      const orphan = orphanToolResultContent(tr);
      if (deferred.length > 0) deferred.push({ role: "user", content: orphan });
      else orphanBlocks.push(...(typeof orphan === "string" ? [{ type: "text", text: orphan }] : orphan));
    }
  }
  for (const id of toolUseIds) {
    if (!seen.has(id)) {
      rules.refuseToolResult("missing");
      resultBlocks.push({
        type: "tool_result",
        tool_use_id: id,
        content: "[missing tool_result for this tool_use in history]",
        is_error: true,
      });
    }
  }
  return { messages: [{ role: "user", content: [...resultBlocks, ...orphanBlocks] }, ...deferred], end, pairedIds };
}
