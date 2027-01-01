import { createHash } from "node:crypto";
import type { OcxMessage, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { IncomingMeta } from "../base";

const MAX_HEADERLESS_HANDLES = 256;
const headerlessHandles = new Map<string, string | "ambiguous">();
const handleReplyKeys = new Map<string, string>();
const handleToolKeys = new Map<string, Set<string>>();

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function messageFingerprint(message: OcxMessage): unknown {
  if (message.role === "assistant") {
    return [message.role, message.content.filter(part => part.type !== "thinking")
      .map(part => part.type === "toolCall" ? [part.id, part.name, part.arguments] : part.text)];
  }
  return message.role === "toolResult"
    ? [message.role, message.toolCallId, message.isError ?? false, message.content]
    : [message.role, message.content];
}

function assistantTextAt(messages: readonly OcxMessage[], start: number): string {
  const parts: string[] = [];
  for (let i = start; i < messages.length && messages[i]!.role === "assistant"; i++) {
    const msg = messages[i]!;
    if (msg.role !== "assistant") break;
    for (const part of msg.content) {
      if (part.type === "text") parts.push(part.text);
    }
  }
  return parts.join("").trim();
}

export function clearHeaderlessStepHandles(): void {
  headerlessHandles.clear();
  handleReplyKeys.clear();
  handleToolKeys.clear();
}

export function forgetHeaderlessStepHandle(handle: string): void {
  const replyKey = handleReplyKeys.get(handle);
  if (replyKey !== undefined) {
    if (headerlessHandles.get(replyKey) === handle) headerlessHandles.delete(replyKey);
    handleReplyKeys.delete(handle);
  }
  const toolKeys = handleToolKeys.get(handle);
  if (toolKeys) {
    for (const key of toolKeys) {
      if (headerlessHandles.get(key) === handle) headerlessHandles.delete(key);
    }
    handleToolKeys.delete(handle);
  }
}

function putHeaderless(key: string, handle: string): void {
  const existing = headerlessHandles.get(key);
  if (existing && existing !== handle) {
    headerlessHandles.set(key, "ambiguous");
    return;
  }
  if (headerlessHandles.size >= MAX_HEADERLESS_HANDLES) {
    const oldest = headerlessHandles.keys().next().value;
    if (oldest !== undefined) headerlessHandles.delete(oldest);
  }
  headerlessHandles.delete(key);
  headerlessHandles.set(key, handle);
}

/** Identify the explicit conversation handle this request carries. */
function explicitConversationId(parsed: OcxParsedRequest, incoming: IncomingMeta): string | undefined {
  const own = incoming.headers.get("thread-id")?.trim() || parsed._codexOwnThreadId?.trim();
  if (own) return `own:${own}`;
  const affinity =
    incoming.headers.get("x-session-id")?.trim() ||
    incoming.headers.get("session_id")?.trim() ||
    incoming.headers.get("session-id")?.trim() ||
    incoming.headers.get("x-session-affinity")?.trim();
  if (affinity) return `session:${affinity}`;
  if (!incoming.headers.has("x-codex-parent-thread-id")) {
    const client = parsed._clientThreadId?.trim() || parsed._reasoningReplayScope?.clientThreadId.trim();
    if (client) return `client:${client}`;
  }
  if (parsed._acpResumeOwner?.key) return "resume";
  if (parsed.previousResponseId) return `response:${parsed.previousResponseId}`;
  return undefined;
}

/** Verified caller and physical provider namespace; undefined when caller authority is absent. */
export function ownedConversationNamespace(
  parsed: OcxParsedRequest,
  incoming: IncomingMeta,
  provider: OcxProviderConfig,
): string | undefined {
  const scope = parsed._reasoningReplayScope;
  const owner = parsed._acpResumeOwner;
  if (owner?.signal.aborted) return undefined;
  const principal = parsed._admissionPrincipalId || scope?.clientPrincipalId;
  const local = scope?.keylessLoopback && !incoming.inboundTransport;
  if (!principal && !local && !owner?.key) return undefined;
  const identity = scope?.current;
  return digest([
    "step-cli-ns", principal ?? null, scope?.clientPrincipalId ?? null, local ? "loopback" : null,
    owner?.key ?? null, parsed.modelId, incoming.providerName ?? identity?.providerName ?? "",
    provider.adapter, provider.baseUrl, identity?.providerDestinationIdentity ?? "",
    identity?.credentialIdentity ?? "",
  ]);
}

/** Headers select a conversation only inside the admission principal's provider namespace. */
export function ownedConversationHandle(
  parsed: OcxParsedRequest,
  incoming: IncomingMeta,
  provider: OcxProviderConfig,
): string | undefined {
  const namespace = ownedConversationNamespace(parsed, incoming, provider);
  if (!namespace) return undefined;
  const conversation = explicitConversationId(parsed, incoming);
  if (!conversation) return undefined;
  return digest(["step-cli", namespace, conversation]);
}

/** Resolve an existing headerless session only by held tool call IDs or exact prior transcript + reply. */
export function lookupHeaderlessStepHandle(namespace: string, parsed: OcxParsedRequest): string | undefined {
  const messages = parsed.context.messages;
  const toolMatches = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "toolResult") {
      const hit = headerlessHandles.get(digest([namespace, "tool", msg.toolCallId]));
      if (hit === "ambiguous") return undefined;
      if (hit) toolMatches.add(hit);
    } else if (msg.role === "assistant") {
      break;
    }
  }
  if (toolMatches.size === 1) return [...toolMatches][0];
  if (toolMatches.size > 1) return undefined;
  for (let i = messages.length - 1; i >= 1; i--) {
    if (messages[i]!.role !== "assistant" || messages[i - 1]!.role === "assistant") continue;
    const replyText = assistantTextAt(messages, i);
    const key = digest([namespace, "reply", parsed.context.systemPrompt ?? [], messages.slice(0, i).map(messageFingerprint), replyText]);
    const hit = headerlessHandles.get(key);
    if (hit === "ambiguous") return undefined;
    if (hit) return hit;
  }
  return undefined;
}

export function rememberHeaderlessStepTool(namespace: string, callId: string, handle: string): void {
  const key = digest([namespace, "tool", callId]);
  putHeaderless(key, handle);
  let keys = handleToolKeys.get(handle);
  if (!keys) { keys = new Set(); handleToolKeys.set(handle, keys); }
  keys.add(key);
}

export function rememberHeaderlessStepReply(namespace: string, parsed: OcxParsedRequest, replyText: string, handle: string): void {
  const priorReplyKey = handleReplyKeys.get(handle);
  if (priorReplyKey !== undefined && headerlessHandles.get(priorReplyKey) === handle) {
    headerlessHandles.delete(priorReplyKey);
  }
  const key = digest([namespace, "reply", parsed.context.systemPrompt ?? [], parsed.context.messages.map(messageFingerprint), replyText.trim()]);
  putHeaderless(key, handle);
  handleReplyKeys.set(handle, key);
}

/** How many turns may queue behind one conversation before a caller is told to retry. */
const MAX_QUEUED_TURNS = 2;

interface ConversationLock {
  chain: Promise<void>;
  waiters: number;
}

const conversationLocks = new Map<string, ConversationLock>();

/** The caller was turned away at the queue cap and never owned the conversation. */
export class ConversationQueueFullError extends Error {
  override readonly name = "ConversationQueueFullError";
}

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
    if (lock.waiters === 0 && conversationLocks.get(handle) === lock) {
      conversationLocks.delete(handle);
    }
    release();
  }
}
