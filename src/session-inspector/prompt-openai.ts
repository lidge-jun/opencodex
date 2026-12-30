import { isRec, safeJsonPretty, summarizeMediaBlock } from "./prompt-content";
import { textDraft, type BlockDraft, type DraftOptions } from "./prompt-drafts";
import type { PromptBlockKind } from "./types";

type Position = Pick<BlockDraft, "section" | "sectionIndex">;

export function openAiMessage(
  position: Position,
  role: string,
  text: string,
  options: DraftOptions,
  source: Pick<BlockDraft, "wireHash"> & { contentHash?: string },
): BlockDraft {
  const kind: PromptBlockKind = role === "system" || role === "developer" || role === "assistant" ? role : "user";
  const label = kind === "system" ? "System" : kind === "developer" ? "Developer" : kind === "assistant" ? "Assistant" : "User";
  return textDraft({ ...position, kind, role, label }, text, options, source);
}

export function openAiMessageText(content: unknown, format: "openai-responses" | "openai-chat", redact: boolean): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return format === "openai-responses" ? safeJsonPretty(content ?? "", redact) : "";
  const imageType = format === "openai-responses" ? "input_image" : "image_url";
  return content.map(part => {
    if (typeof part === "string") return part;
    if (!isRec(part)) return "";
    if (typeof part.text === "string") return part.text;
    if (part.type === imageType || part.type === "image") return summarizeMediaBlock(part);
    return safeJsonPretty(part, redact);
  }).filter(Boolean).join("\n\n");
}

interface ToolCall {
  toolName: string;
  toolCallId?: string;
  arguments: unknown;
  input?: unknown;
  wireHash: string;
}

export function openAiToolCall(
  position: Position,
  call: ToolCall,
  callNames: Map<string, string>,
  options: DraftOptions,
): BlockDraft {
  const { toolName, toolCallId, wireHash } = call;
  if (toolCallId) callNames.set(toolCallId, toolName);
  const rawArgs = typeof call.arguments === "string" ? call.arguments
    : typeof call.input === "string" ? call.input
      : safeJsonPretty(call.arguments ?? call.input ?? {}, options.redact);
  let formatted = rawArgs;
  if (typeof call.arguments === "string") {
    try {
      formatted = safeJsonPretty(JSON.parse(call.arguments), options.redact);
    } catch { /* Keep incomplete arguments verbatim. */ }
  }
  return textDraft({
    ...position,
    kind: "tool-call",
    role: "assistant",
    label: `Tool Call: ${toolName}`,
    toolName,
    ...(toolCallId ? { toolCallId } : {}),
  }, formatted, options, { wireHash, tokenText: `${toolName} ${rawArgs}` });
}

export function openAiToolResult(
  position: Position,
  result: { toolName: string; toolCallId?: string; wireHash: string; text: string },
  options: DraftOptions,
): BlockDraft {
  const { toolName, toolCallId, text, wireHash } = result;
  return textDraft({
    ...position,
    kind: "tool-result",
    role: "tool",
    label: `Tool Result: ${toolName}`,
    toolName,
    ...(toolCallId ? { toolCallId } : {}),
  }, text, options, { wireHash });
}
