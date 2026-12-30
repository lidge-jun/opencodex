import { createHash } from "node:crypto";
import type { OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { IncomingMeta } from "../base";

/** Conversation identity and turn ordering. */

/** Identify the conversation this request belongs to. */
export function conversationHandle(parsed: OcxParsedRequest, incoming: IncomingMeta): string | undefined {
  const own = incoming.headers.get("thread-id")?.trim() || parsed._codexOwnThreadId?.trim();
  if (own) return `own:${own}`;
  const affinity =
    incoming.headers.get("session_id")?.trim() ||
    incoming.headers.get("session-id")?.trim() ||
    incoming.headers.get("x-session-affinity")?.trim();
  if (affinity) return `session:${affinity}`;
  // A parent thread id belongs to the SUB-agent it spawned, so it must not be read as this turn's own
  // conversation; it is only consulted when no parent is present.
  if (!incoming.headers.has("x-codex-parent-thread-id")) {
    const client = parsed._clientThreadId?.trim();
    if (client) return `client:${client}`;
  }
  if (parsed.previousResponseId) return `response:${parsed.previousResponseId}`;
  // Deliberately undefined rather than a shared "default": Claude Code, Grok Build and generic Chat
  // clients all send requests with no identity, and collapsing them onto one handle would let one client
  // read another's context and deliver its tool result into another's query.
  return undefined;
}

/** Headers select a conversation only inside the admission principal's provider namespace. */
export function ownedConversationHandle(
  parsed: OcxParsedRequest,
  incoming: IncomingMeta,
  provider: OcxProviderConfig,
): string | undefined {
  const principal = parsed._reasoningReplayScope?.clientPrincipalId;
  const conversation = conversationHandle(parsed, incoming);
  if (!principal || !conversation) return undefined;
  const identity = parsed._reasoningReplayScope?.current;
  // Reuse the server-owned replay principal and physical provider identity. Never accept a
  // principal, provider name or continuation handle from request headers/providerState.
  return createHash("sha256").update(JSON.stringify([
    "step-cli", principal, incoming.providerName ?? identity?.providerName ?? "",
    provider.adapter, provider.baseUrl, identity?.providerDestinationIdentity ?? "",
    identity?.credentialIdentity ?? "", conversation,
  ])).digest("hex");
}

/** How many turns may queue behind one conversation before a caller is told to retry. */
export const MAX_QUEUED_TURNS = 2;

/** Hard ceiling on waiting for a terminal event from the CLI. */

interface ConversationLock {
  /** Settles when every queued turn ahead of this one has finished. */
  chain: Promise<void>;
  /** Turns waiting or running; used to refuse an unbounded pile-up. */
  waiters: number;
}

/** Per-conversation serialisation. */
const conversationLocks = new Map<string, ConversationLock>();

/** The caller was turned away at the queue cap and never owned the conversation. */
export class ConversationQueueFullError extends Error {
  override readonly name = "ConversationQueueFullError";
}

/**
 * Exported for its regression test: the queue cap is the only path in this adapter that refuses
 * rather than degrades, and it has to be observable to be trusted.
 */
export async function withConversationLock<T>(handle: string, task: () => Promise<T>): Promise<T> {
  const existing = conversationLocks.get(handle);
  if (existing && existing.waiters >= MAX_QUEUED_TURNS + 1) {
    throw new ConversationQueueFullError(
      `StepCode serves one turn per conversation at a time and ${existing.waiters} are already queued for this one.`,
    );
  }
  const previous = existing?.chain ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const chain = previous.then(
    () => gate,
    () => gate,
  );
  const lock: ConversationLock = existing ?? { chain, waiters: 0 };
  lock.chain = chain;
  lock.waiters += 1;
  if (!existing) conversationLocks.set(handle, lock);
  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    lock.waiters -= 1;
    // Drop the entry once every queued turn on this handle has finished — otherwise the map
    // would retain one settled promise per conversation handle for the life of the process.
    if (lock.waiters === 0 && conversationLocks.get(handle) === lock) {
      conversationLocks.delete(handle);
    }
    release();
  }
}

/** One pool per OpenCodex home, so two homes in one process never share a StepCode session. */
