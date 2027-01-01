import type { TranslatorBudget } from "../lib/translator-budget";
import { anthropicProgressEnvelope, isAnthropicProgressMirror } from "../responses/anthropic-progress";
import { decodeReasoningEnvelope, encodeReasoningEnvelope, isFutureReasoningEnvelope } from "../responses/reasoning-envelope";
import {
  anthropicUsage, isClaudeWebSearchToolName, isRec, nativeEncryptedReasoning, parseToolArguments,
  sanitizeWebSearchInput, uuid, webSearchPairFromItem, type Rec, type RefusalMask,
} from "./outbound-wire";

interface MessageContext {
  model: string;
  translatorBudget?: TranslatorBudget;
  nativeReasoningTagFor?: (blob: string) => string | undefined;
  content: Rec[];
  sawToolUse: boolean;
  refusals: Rec[];
  webSearchRequests: number;
}

function appendReasoning(ctx: MessageContext, item: Rec) {
  const parts: string[] = [];
  for (const entries of [item.summary, item.content]) {
    if (!Array.isArray(entries)) continue;
    for (const part of entries) {
      if (isRec(part) && typeof part.text === "string" && part.text.length > 0) parts.push(part.text);
    }
  }
  const encrypted = typeof item.encrypted_content === "string" ? item.encrypted_content : "";
  const env = encrypted ? decodeReasoningEnvelope(encrypted, ctx.translatorBudget) : null;
  for (const data of env?.red ?? []) ctx.content.push({ type: "redacted_thinking", data });
  const native = nativeEncryptedReasoning(encrypted);
  const { nativeReasoningTagFor } = ctx;
  const tag = native && nativeReasoningTagFor?.(native);
  const signature = env?.sig ?? (isFutureReasoningEnvelope(encrypted) ? encrypted : undefined);
  if (!parts.length && !signature && !tag) return;
  // Only progress commentary may expose the envelope's otherwise hidden text.
  const text = env?.upd ? env.txt! : parts.join("\n\n");
  const nat = tag ? { enc: native, model: ctx.model, tag, ...(typeof item.id === "string" && item.id.length > 0 ? { id: item.id } : {}) } : undefined;
  ctx.content.push({
    type: "thinking", thinking: text,
    signature: signature ?? encodeReasoningEnvelope({ txt: text, ...(nat ? { nat } : {}) }, ctx.translatorBudget),
  });
}

function appendItem(ctx: MessageContext, item: Rec) {
  switch (item.type) {
    case "message":
      if (!Array.isArray(item.content)) return;
      for (const part of item.content) {
        if (!isRec(part)) continue;
        if (part.type === "output_text" && typeof part.text === "string" && part.text.length > 0) {
          ctx.content.push({ type: "text", text: part.text });
        } else if (part.type === "refusal" && typeof part.refusal === "string" && part.refusal.length > 0) {
          const last = ctx.refusals.at(-1);
          if (last && last === ctx.content.at(-1)) last.text += part.refusal;
          else {
            const block: Rec = { type: "text", text: part.refusal };
            ctx.content.push(block);
            ctx.refusals.push(block);
          }
        }
      }
      break;
    case "reasoning":
      appendReasoning(ctx, item);
      break;
    case "function_call": {
      ctx.sawToolUse = true;
      const input = parseToolArguments(item.arguments);
      const name = typeof item.name === "string" ? item.name : "";
      ctx.content.push({
        type: "tool_use",
        id: typeof item.call_id === "string" ? item.call_id : "toolu_" + uuid(),
        name,
        input: isClaudeWebSearchToolName(name) ? sanitizeWebSearchInput(input) : input,
      });
      break;
    }
    case "web_search_call": {
      const pair = webSearchPairFromItem(item);
      if (!pair) return;
      ctx.content.push({ type: "server_tool_use", id: pair.id, name: pair.name, input: pair.input });
      ctx.content.push({ type: pair.resultType, tool_use_id: pair.id, content: pair.resultContent });
      if (pair.completed && pair.name === "web_search") ctx.webSearchRequests++;
      break;
    }
  }
}

export function translateResponsesJson(
  json: unknown,
  model: string,
  translatorBudget: TranslatorBudget | undefined,
  nativeReasoningTagFor: MessageContext["nativeReasoningTagFor"],
  outcome: (body: Rec, sawToolUse: boolean) => string | Rec,
  refusalMask?: RefusalMask,
): Rec {
  const body = isRec(json) ? json : {};
  const output = Array.isArray(body.output) ? body.output : [];
  const ctx: MessageContext = { model, translatorBudget, nativeReasoningTagFor, content: [], sawToolUse: false, refusals: [], webSearchRequests: 0 };
  for (const [index, item] of output.entries()) {
    if (index > 0 && isAnthropicProgressMirror(item, anthropicProgressEnvelope(output[index - 1], translatorBudget))) continue;
    if (isRec(item)) appendItem(ctx, item);
  }
  // Mask the joined text, because a credential can be split across adjacent refusal parts.
  for (const block of ctx.refusals) block.text = refusalMask?.apply?.(block.text as string) ?? block.text;
  const rawStopReason = outcome(body, ctx.sawToolUse);
  if (typeof rawStopReason !== "string") return rawStopReason;
  const stopReason = ctx.refusals.length > 0 && rawStopReason === "end_turn" ? "refusal" : rawStopReason;
  return {
    id: "msg_" + uuid(),
    type: "message",
    role: "assistant",
    content: ctx.content,
    model,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: anthropicUsage(body.usage, ctx.webSearchRequests),
  };
}
