import { isRec, safeJsonPretty, type Rec } from "./prompt-content";
import { otherDraft, promptHash, textDraft, type BlockDraft, type DraftOptions } from "./prompt-drafts";
import { openAiMessage, openAiMessageText, openAiToolCall, openAiToolResult } from "./prompt-openai";
import { appendTools, buildToolsBlock } from "./prompt-tools";

function additionalTools(entries: unknown[], sectionIndex: number, options: DraftOptions): BlockDraft | null {
  const flattened: unknown[] = [];
  for (const entry of entries) {
    if (!isRec(entry) || entry.type !== "namespace" || !Array.isArray(entry.tools)) {
      flattened.push(entry);
      continue;
    }
    const ns = typeof entry.name === "string" ? entry.name : "";
    for (const nested of entry.tools) {
      if (!isRec(nested)) continue;
      const name = typeof nested.name === "string" ? nested.name : "tool";
      flattened.push({ ...nested, name: ns && ns !== "functions" ? `${ns}.${name}` : name });
    }
  }
  const tools = buildToolsBlock(flattened, "openai-responses", options);
  if (!tools) return null;
  return {
    ...tools,
    section: "messages",
    sectionIndex,
    label: `Additional Tools (${tools.toolCount ?? flattened.length})`,
  };
}

function reasoningText(item: Rec): string {
  const parts = Array.isArray(item.summary)
    ? item.summary.filter(isRec).map(s => typeof s.text === "string" ? s.text : "").filter(Boolean)
    : [];
  if (typeof item.encrypted_content === "string" && item.encrypted_content.length > 0) {
    parts.push(`[Encrypted reasoning payload: ${item.encrypted_content.length} chars]`);
  }
  return parts.join("\n\n") || "[Reasoning item]";
}

function inputItem(
  item: Rec,
  sectionIndex: number,
  callNames: Map<string, string>,
  options: DraftOptions,
): BlockDraft | null {
  const type = typeof item.type === "string" ? item.type : "message";
  const position = { section: "messages", sectionIndex } as const;
  const wireHash = promptHash(item);
  if (type === "additional_tools" && Array.isArray(item.tools)) {
    return additionalTools(item.tools, sectionIndex, options);
  }
  if (type === "reasoning") {
    return textDraft({
      ...position, kind: "thinking", role: "assistant", label: "Reasoning",
    }, reasoningText(item), options, { wireHash });
  }
  if (type === "function_call" || type === "custom_tool_call") {
    return openAiToolCall(position, {
      toolName: typeof item.name === "string" ? item.name : "tool",
      toolCallId: typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : undefined,
      arguments: item.arguments,
      input: item.input,
      wireHash,
    }, callNames, options);
  }
  if (type === "function_call_output" || type === "custom_tool_call_output") {
    const toolCallId = typeof item.call_id === "string" ? item.call_id : undefined;
    const toolName = (toolCallId ? callNames.get(toolCallId) : undefined) ?? "tool";
    const text = typeof item.output === "string" ? item.output : safeJsonPretty(item.output ?? "", options.redact);
    return openAiToolResult(position, { toolName, toolCallId, text, wireHash }, options);
  }
  if (type === "message" || typeof item.role === "string") {
    const role = typeof item.role === "string" ? item.role : "user";
    const text = openAiMessageText(item.content, "openai-responses", options.redact);
    // Volatile item IDs and status must not break a matching prefix.
    const contentHash = promptHash({ type: "message", role, content: item.content ?? "" });
    return openAiMessage(position, role, text, options, { contentHash, wireHash });
  }
  return otherDraft({ sectionIndex, label: type }, item, options, { wireHash });
}

export function parseResponsesBody(body: Rec, options: DraftOptions): BlockDraft[] {
  const drafts: BlockDraft[] = [];
  if (typeof body.instructions === "string" && body.instructions.length > 0) {
    drafts.push(textDraft({
      section: "instructions", sectionIndex: 0, kind: "system", role: "system", label: "Instructions",
    }, body.instructions, options, {
      wireHash: promptHash({ section: "instructions", text: body.instructions }),
      fallback: "System instructions",
    }));
  }
  appendTools(drafts, body.tools, "openai-responses", options);

  if (typeof body.input === "string" && body.input.length > 0) {
    drafts.push(textDraft({
      section: "messages", sectionIndex: 0, kind: "user", role: "user", label: "User",
    }, body.input, options, { wireHash: promptHash({ input: body.input }), fallback: "User input" }));
  } else if (Array.isArray(body.input)) {
    const callNames = new Map<string, string>();
    const start = drafts.length;
    for (const item of body.input) {
      const sectionIndex = drafts.length - start;
      if (typeof item === "string") {
        drafts.push(openAiMessage({ section: "messages", sectionIndex }, "user", item, options, { wireHash: promptHash(item) }));
      } else if (isRec(item)) {
        const draft = inputItem(item, sectionIndex, callNames, options);
        if (draft) drafts.push(draft);
      }
    }
  }
  return drafts;
}
