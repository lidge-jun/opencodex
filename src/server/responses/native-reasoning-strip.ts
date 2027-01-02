import { decodeReasoningEnvelope, isReasoningDisplayCopy } from "../../responses/reasoning-envelope";
import { rememberReasoningDisplayCopyForSend } from "../../responses/reasoning-replay-cache";
import type { OcxParsedRequest } from "../../types";

export function stripNativeReasoningBlobs(parsed: OcxParsedRequest, rejected: (blob: string) => boolean): void {
  const input = (parsed._rawBody as { input?: unknown } | undefined)?.input;
  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i++) {
      const item = input[i];
      if (item && typeof item === "object" && item.type === "reasoning" && typeof item.encrypted_content === "string"
        && rejected(item.encrypted_content)) {
        // Expansion owns the array but shares prefix items with resident response history.
        // Filter this send without changing what a later continuation can replay.
        const copy = { ...item };
        if (isReasoningDisplayCopy(item, decodeReasoningEnvelope(item.encrypted_content))) {
          rememberReasoningDisplayCopyForSend(copy);
        }
        delete copy.encrypted_content;
        delete copy.id;
        input[i] = copy;
      }
    }
  }
  for (const message of parsed.context.messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "thinking" || typeof part.signature !== "string") continue;
      try {
        const item: unknown = JSON.parse(part.signature);
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const reasoning = item as Record<string, unknown>;
        if (reasoning.type !== "reasoning" || typeof reasoning.encrypted_content !== "string"
          || !rejected(reasoning.encrypted_content)) continue;
        delete reasoning.encrypted_content;
        delete reasoning.id;
        part.signature = JSON.stringify(reasoning);
        delete part.itemId;
      } catch { /* A provider signature is not the parser's JSON carrier. */ }
    }
  }
}
