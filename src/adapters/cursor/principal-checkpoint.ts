/** Identity of a saved checkpoint for callers that send no client thread id. */
import { createHash } from "node:crypto";
import type { OcxMessage, OcxParsedRequest } from "../../types";

/** The verified caller, narrowed by its session when one is known. */
function cursorPrincipalOwner(parsed: OcxParsedRequest): string | undefined {
  const scope = parsed._reasoningReplayScope;
  const session = scope?.clientThreadId.trim() || null;
  const principal = parsed._admissionPrincipalId?.trim() || scope?.clientPrincipalId?.trim();
  if (principal) return JSON.stringify(["principal", principal, session]);
  if (scope?.keylessLoopback === true && session) return JSON.stringify(["loopback", session]);
  const owner = parsed._acpResumeOwner;
  return owner && !owner.signal.aborted && owner.key ? JSON.stringify(["acp-owner", owner.key]) : undefined;
}

/** Fingerprint of the visible reply, comparable between the emitted stream and the client's replay. */
export class CursorReplyFingerprint {
  private readonly text = createHash("sha256");
  private readonly toolCallIds: string[] = [];
  private seen = false;

  noteText(text: string): void {
    const visible = text.replace(/\s+/g, "");
    if (!visible) return;
    this.seen = true;
    this.text.update(visible);
  }

  noteToolCall(id: string): void {
    this.seen = true;
    this.toolCallIds.push(id);
  }

  value(): string | undefined {
    return this.seen ? JSON.stringify([this.text.copy().digest("hex"), this.toolCallIds]) : undefined;
  }
}

function replyAt(messages: readonly OcxMessage[], start: number): string | undefined {
  const reply = new CursorReplyFingerprint();
  for (let index = start; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role !== "assistant") break;
    for (const part of message.content) {
      if (part.type === "text") reply.noteText(part.text);
      else if (part.type === "toolCall") reply.noteToolCall(part.id);
    }
  }
  return reply.value();
}

function messageIdentity(message: OcxMessage): string {
  if (message.role === "assistant") {
    return JSON.stringify([message.role, message.content.filter(part => part.type !== "thinking")
      .map(part => part.type === "toolCall" ? [part.id, part.namespace, part.name, part.arguments] : part.text)]);
  }
  return JSON.stringify(message.role === "toolResult"
    ? [message.role, message.toolCallId, message.isError, message.content]
    : [message.role, message.content]);
}

function checkpointKey(owner: string, prefixDigest: string, reply: string): string {
  return createHash("sha256").update(JSON.stringify(["ocx:cursor:principal-ckpt", owner, prefixDigest, reply])).digest("hex");
}

/** Key for the checkpoint this turn captured after answering every message in the request. */
export function cursorPrincipalCheckpointKey(
  parsed: OcxParsedRequest,
  systemDigest: string,
  reply: string | undefined,
): string | undefined {
  const owner = cursorPrincipalOwner(parsed);
  if (!owner || !reply) return undefined;
  const prefix = createHash("sha256").update(systemDigest);
  for (const message of parsed.context.messages) prefix.update("\0").update(messageIdentity(message));
  return checkpointKey(owner, prefix.digest("hex"), reply);
}

/**
 * Keys this history could have been answered under, newest first. Binding the recorded reply keeps
 * two sessions that open with the same message from reading each other's state.
 */
export function cursorPrincipalCheckpointCandidates(parsed: OcxParsedRequest, systemDigest: string): string[] {
  const owner = cursorPrincipalOwner(parsed);
  if (!owner) return [];
  const { messages } = parsed.context;
  const prefix = createHash("sha256").update(systemDigest);
  const keys: string[] = [];
  messages.forEach((message, index) => {
    const startsReply = index > 0 && message.role === "assistant" && messages[index - 1]!.role !== "assistant";
    const reply = startsReply ? replyAt(messages, index) : undefined;
    if (reply) keys.push(checkpointKey(owner, prefix.copy().digest("hex"), reply));
    prefix.update("\0").update(messageIdentity(message));
  });
  return keys.reverse();
}
