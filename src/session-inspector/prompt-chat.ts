import { isRec, type Rec } from "./prompt-content";
import { promptHash, textDraft, type BlockDraft, type DraftOptions } from "./prompt-drafts";
import { openAiMessage, openAiMessageText, openAiToolCall, openAiToolResult } from "./prompt-openai";
import { appendTools } from "./prompt-tools";
import type { PromptBlockSection } from "./types";

export function parseOpenAiChatBody(body: Rec, options: DraftOptions): BlockDraft[] {
  const drafts: BlockDraft[] = [];
  const callNames = new Map<string, string>();
  const messages = Array.isArray(body.messages) ? body.messages.filter(isRec) : [];

  function pushChatMessage(msg: Rec, section: PromptBlockSection, sectionIndex: number): void {
    const position = { section, sectionIndex };
    const role = typeof msg.role === "string" ? msg.role : "user";
    const wireHash = promptHash(msg);
    if (role === "assistant" && typeof msg.reasoning_content === "string" && msg.reasoning_content.length > 0) {
      drafts.push(textDraft({
        ...position, kind: "thinking", role, label: "Thinking",
      }, msg.reasoning_content, options, { wireHash: promptHash({ role, reasoning_content: msg.reasoning_content }) }));
    }

    const text = openAiMessageText(msg.content, "openai-chat", options.redact);
    if (role === "tool") {
      const toolCallId = typeof msg.tool_call_id === "string" ? msg.tool_call_id : undefined;
      const toolName = (typeof msg.name === "string" && msg.name) || (toolCallId && callNames.get(toolCallId)) || "tool";
      drafts.push(openAiToolResult(position, { toolName, toolCallId, text, wireHash }, options));
      return;
    }

    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (text.length > 0 || calls.length === 0) {
      drafts.push(openAiMessage(position, role, text, options, { wireHash }));
    }
    for (const call of calls) {
      if (!isRec(call)) continue;
      const fn = isRec(call.function) ? call.function : undefined;
      drafts.push(openAiToolCall(position, {
        toolName: typeof fn?.name === "string" ? fn.name : typeof call.name === "string" ? call.name : "tool",
        toolCallId: typeof call.id === "string" ? call.id : undefined,
        arguments: fn?.arguments ?? call,
        wireHash: promptHash(call),
      }, callNames, options));
    }
  }

  let split = 0;
  while (split < messages.length && (messages[split]!.role === "system" || messages[split]!.role === "developer")) {
    pushChatMessage(messages[split]!, "system", split);
    split++;
  }
  appendTools(drafts, body.tools, "openai-chat", options);
  for (let i = split; i < messages.length; i++) {
    pushChatMessage(messages[i]!, "messages", i - split);
  }
  return drafts;
}
