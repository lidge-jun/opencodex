import { createHash, randomUUID } from "node:crypto";
import type { CapturedTurn, PromptBlock, WireFormat } from "./types";

const FALLBACK_WINDOW_MS = 30 * 60 * 1000;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function identifier(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const id = value.trim();
  return id && id.length <= 512 && !/[\u0000-\u001f\u007f]/.test(id) ? id : undefined;
}

export interface InspectorIdentity {
  root?: string;
  child?: string;
  parent?: string;
  claude?: boolean;
  ownThread?: boolean;
  /** A promoted prompt cache key is a routing hint and may be shared across conversations. */
  promotedConversationId?: string;
}

/** Read identity before adapters replace the headers. Never retain the header bag or turn metadata. */
export function inspectorIdentity(
  headers: Headers, turn?: Readonly<Record<string, unknown>> | null, promotedSessionId?: string,
): InspectorIdentity {
  const claudeSession = identifier(headers.get("x-claude-code-session-id"));
  const promotedConversationId = promotedSessionId && digest(promotedSessionId);
  const agent = identifier(headers.get("x-claude-code-agent-id"));
  const parentAgent = identifier(headers.get("x-claude-code-parent-agent-id"));
  if (claudeSession || agent) {
    return {
      claude: true, promotedConversationId,
      root: claudeSession && digest(claudeSession),
      child: agent && "claude-" + digest(agent),
      parent: parentAgent && agent !== parentAgent ? "claude-" + digest(parentAgent) : undefined,
    };
  }

  const session = promotedSessionId ? undefined : identifier(headers.get("session_id")) ?? identifier(headers.get("session-id"));
  let parent = identifier(headers.get("x-codex-parent-thread-id"));
  let thread = identifier(headers.get("thread-id")) ?? identifier(headers.get("thread_id"));
  const spawned = headers.get("x-openai-subagent") === "collab_spawn" || turn?.subagent_kind === "thread_spawn";
  const frameThread = identifier(turn?.thread_id);
  const frameParent = identifier(turn?.parent_thread_id);
  if ((!thread || !frameThread || thread === frameThread) && (!parent || !frameParent || parent === frameParent)) {
    thread ??= frameThread;
    if (spawned) parent ??= frameParent;
  }
  const own = thread ?? (parent && session !== parent ? session : undefined);
  const root = parent ?? session ?? identifier(headers.get("x-session-id"))
    ?? identifier(headers.get("x-opencode-session")) ?? thread;
  // A cache key can name a whole cohort. It is never proof of a fork.
  const child = own && own !== parent && (parent || spawned || (session && own !== session)) ? own : undefined;
  return {
    root: root && digest(root), child, parent, ownThread: Boolean(thread),
    promotedConversationId,
  };
}

export function subagentId(thread: string, root?: string): string {
  return "sub-" + digest(root ? JSON.stringify([root, thread]) : thread).slice(0, 24);
}

export interface SessionLineage {
  id: string;
  parentSessionId?: string;
  subagentThreadId?: string;
  conversationId?: string;
  lastActivityAt: number;
  turns: CapturedTurn[];
}

export function resolveAgent(
  sessions: ReadonlyMap<string, SessionLineage>,
  identity: InspectorIdentity,
  conversationId?: string,
): Pick<SessionLineage, "id" | "parentSessionId" | "subagentThreadId"> | undefined {
  const { child, parent } = identity;
  if (!child) return;
  const root = conversationId ?? identity.root;
  let parentSessionId = root;
  if (identity.claude && parent) {
    parentSessionId = subagentId(parent, root);
  } else if (parent) {
    // A nested Codex child names its immediate parent by thread, not by the inspector's id.
    const matches = [...sessions.values()].filter(s =>
      s.subagentThreadId === parent && (s.parentSessionId === root || root === digest(parent)));
    if (matches.length === 1) parentSessionId = matches[0]!.id;
  }
  const legacy = sessions.get(subagentId(child));
  const id = legacy && legacy.parentSessionId === parentSessionId
    ? legacy.id : subagentId(child, root);
  return { id, parentSessionId, subagentThreadId: child };
}

/** A tool result is only evidence of omitted history if its call isn't already on the wire. */
export function orphanResultIds(blocks: readonly PromptBlock[]): string[] {
  const ids = new Set<string>();
  for (const block of blocks) {
    if (block.section !== "messages" || block.kind === "tool-definitions") continue;
    if (block.kind !== "tool-result") break;
    if (!block.toolCallId) return [];
    ids.add(block.toolCallId);
  }
  return [...ids];
}

export interface LinkEvidence {
  previousResponseId?: string;
  resultIds: string[];
  wireFormat: WireFormat;
  provider: string;
  client?: string;
}

function matchesParent(turn: CapturedTurn, link: LinkEvidence): boolean {
  if (turn.wireFormat !== link.wireFormat || (turn.wireProvider ?? turn.provider) !== link.provider
    || (turn.client && link.client && turn.client !== link.client)) return false;
  if (link.previousResponseId) return turn.upstreamResponseId === link.previousResponseId;
  return link.resultIds.length > 0 && link.resultIds.every(id =>
    turn.responseBlocks?.some(b => b.kind === "tool-call" && b.toolCallId === id));
}

export function uniqueParent(turns: readonly CapturedTurn[], link: LinkEvidence): CapturedTurn | undefined {
  if (!link.previousResponseId && !link.resultIds.length) return;
  let match: CapturedTurn | undefined;
  for (const turn of turns) {
    if (!matchesParent(turn, link)) continue;
    if (match) return;
    match = turn;
  }
  return match;
}

/** Only an unambiguous correlation may bring a headerless delta into an existing session. */
export function linkedSession(
  sessions: ReadonlyMap<string, SessionLineage>, link: LinkEvidence, now: number, rootId?: string,
): string | undefined {
  if (!link.previousResponseId && !link.resultIds.length) return;
  let match: string | undefined;
  for (const session of sessions.values()) {
    if (rootId && session.id !== rootId) {
      let parent = session.parentSessionId;
      const seen = new Set<string>();
      while (parent && parent !== rootId && !seen.has(parent)) {
        seen.add(parent);
        parent = sessions.get(parent)?.parentSessionId;
      }
      if (parent !== rootId) continue;
    }
    if (!link.previousResponseId && now - session.lastActivityAt > FALLBACK_WINDOW_MS) continue;
    for (const turn of session.turns) {
      if (!matchesParent(turn, link)) continue;
      if (match) return;
      match = session.id;
    }
  }
  return match;
}

export function anonymousSessionId(
  sessions: Iterable<SessionLineage>, blocks: readonly PromptBlock[], link: LinkEvidence, now: number,
): string {
  // A repeated opening prompt alone is common across unrelated tasks. Require history too.
  const firstUser = blocks.find(b => b.kind === "user");
  if (firstUser && blocks.some(b => b.section === "messages" && b.index > firstUser.index)
    && !link.previousResponseId && !link.resultIds.length) {
    let match: string | undefined;
    const prefix = blocks.slice(0, firstUser.index + 1);
    for (const session of sessions) {
      if (!session.id.startsWith("anon-") || now - session.lastActivityAt > FALLBACK_WINDOW_MS) continue;
      const first = session.turns[0];
      if (!first || (first.wireProvider ?? first.provider) !== link.provider || first.client !== link.client || first.wireFormat !== link.wireFormat) continue;
      if (first.blocks.find(b => b.kind === "user")?.index !== firstUser.index
        || !prefix.every((b, i) => first.blocks[i]?.contentHash === b.contentHash)) continue;
      if (match) return "anon-" + randomUUID();
      match = session.id;
    }
    if (match) return match;
  }
  return "anon-" + randomUUID();
}
