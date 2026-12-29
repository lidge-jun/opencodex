import { hasRecordedTrailingDeliveredFinalAnswer } from "../../responses/turn-termination";
import type {
  OcxAssistantMessage,
  OcxMessage,
  OcxParsedRequest,
} from "../../types";
import type { KiroImage } from "../kiro-images";
import type { KiroHistoryEntry, KiroToolResult, KiroToolUse } from "./wire";

/** Refuse request controls the Kiro wire cannot honour (forced tool choice, service tiers) before a request is built. */
export function validateKiroCapabilities(parsed: OcxParsedRequest): void {
  const choice = parsed.options.toolChoice;
  if (choice !== undefined && choice !== "auto" && choice !== "none") {
    throw new Error("Kiro supports only automatic tool choice or tool_choice:none");
  }
  if (parsed.options.serviceTier !== undefined) {
    throw new Error("Kiro does not support service tiers");
  }
  // Structured output is a real contract the wire has no response mode for, so it is not validated here:
  // buildKiroPayload emulates it through the private structured-output tool (structured-output.ts), and
  // the stream relays only JSON that tool or the bounded retry produced, or fails the turn.
}

export type KiroTurn =
  | {
      kind: "user";
      content: string;
      images: KiroImage[];
      toolResults: KiroToolResult[];
      /** True only for the proxy-generated acknowledgement that follows a delivered final answer. */
       answerDeliveredAck?: boolean;
    }
  | {
      kind: "assistant";
      content: string;
      toolUses: KiroToolUse[];
      redactedReasoning?: string;
      /** True when this assistant turn was the DELIVERED final answer (Responses `phase: "final_answer"`). */
      finalAnswer?: boolean;
    };

/** True when the LAST content-bearing message is an assistant final answer that closed its turn. */
export function hasTrailingDeliveredFinalAnswer(messages: readonly OcxMessage[], parsed?: OcxParsedRequest): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant") return false;
    const aMsg = msg as OcxAssistantMessage;
    const hasToolCall = (aMsg.content ?? []).some(part => part.type === "toolCall");
    if (hasToolCall) return false;
    const hasText = (aMsg.content ?? []).some(part => part.type === "text" && part.text.trim());
    if (!hasText) continue;
    return aMsg.phase === "final_answer"
      || (parsed !== undefined && hasRecordedTrailingDeliveredFinalAnswer(parsed, messages));
  }
  return false;
}

export function appendTurnText(target: string, next: string): string {
  if (!next) return target;
  return target ? `${target}\n\n${next}` : next;
}

export function validateKiroConversationState(history: KiroHistoryEntry[], currentMessage: KiroHistoryEntry): void {
  const entries = [...history, currentMessage];
  const pendingToolUses = new Set<string>();
  let previousRole: "user" | "assistant" | undefined;

  for (const entry of entries) {
    const user = entry.userInputMessage;
    const assistant = entry.assistantResponseMessage;
    if (Boolean(user) === Boolean(assistant)) {
      throw new Error("Kiro conversation entries must contain exactly one message role");
    }
    const role = user ? "user" : "assistant";
    if (role === previousRole) throw new Error("Kiro conversation roles must alternate");
    previousRole = role;

    if (user) {
      const hasPayload = Boolean(user.content.trim())
        || Boolean(user.images?.length)
        || Boolean(user.userInputMessageContext?.toolResults?.length);
      if (!hasPayload) throw new Error("Kiro user messages must not be empty");
      for (const result of user.userInputMessageContext?.toolResults ?? []) {
        if (!pendingToolUses.delete(result.toolUseId)) {
          throw new Error(`Kiro tool result has no matching tool use ${JSON.stringify(result.toolUseId)}`);
        }
        if (!result.content.some(part => part.text.trim())) {
          throw new Error(`Kiro tool result must not be empty ${JSON.stringify(result.toolUseId)}`);
        }
      }
      continue;
    }

    const toolUses = assistant?.toolUses ?? [];
    if (!assistant?.content.trim() && toolUses.length === 0) {
      throw new Error("Kiro assistant messages must not be empty");
    }
    for (const toolUse of toolUses) {
      if (pendingToolUses.has(toolUse.toolUseId)) {
        throw new Error(`Kiro conversation contains duplicate tool use ${JSON.stringify(toolUse.toolUseId)}`);
      }
      pendingToolUses.add(toolUse.toolUseId);
    }
  }
  if (pendingToolUses.size > 0) throw new Error("Kiro conversation contains an unanswered tool use");
}
