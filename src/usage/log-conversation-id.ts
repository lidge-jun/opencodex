/** Opaque conversation IDs and their query forms for request logs and indexed usage history. */
import { createHash } from "node:crypto";

/** Reject absurdly long client strings before hashing (DoS / JSONL bloat). */
export const LOG_CONVERSATION_ID_INPUT_MAX = 4096;
/** Persisted / filterable form is always a 32-char hex digest. */
export const LOG_CONVERSATION_ID_LEN = 32;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function sanitizeConversationIdInput(raw: string | undefined | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // Reject control characters that would break JSONL / UI paste.
  if (hasControlChars(trimmed)) return undefined;
  if (trimmed.length > LOG_CONVERSATION_ID_INPUT_MAX) return undefined;
  return trimmed;
}

/**
 * Cap / sanitize a correlation id for persistence.
 * Always hashes so client-controlled headers cannot land emails or short secrets in usage.jsonl.
 */
export function normalizeLogConversationId(raw: string | undefined | null): string | undefined {
  const trimmed = sanitizeConversationIdInput(raw);
  if (!trimmed) return undefined;
  return createHash("sha256").update(trimmed).digest("hex").slice(0, LOG_CONVERSATION_ID_LEN);
}

const CODEX_THREAD_LINK_PREFIX = "codex://threads/";
/** Real thread links stay well under this bound; larger pastes skip unwrapping so per-row matching stays cheap. */
const LOG_CONVERSATION_LINK_MAX = 512;

/**
 * Unwrap a pasted `codex://threads/<id>` deep link to the bare thread id. Codex's
 * "copy session link" clipboard carries that URI form while clients send the bare id
 * on the wire, so Logs search accepts either paste without changing what is persisted.
 * Query/fragment metadata (e.g. `?hostId=…`) belongs to the link, not the id, and is
 * dropped. The scan is a bounded linear walk — no ambiguous regex — because this runs
 * per log row on every filter evaluation.
 */
export function unwrapLogConversationQuery(query: string): string {
  const trimmed = query.trim();
  if (
    trimmed.length > LOG_CONVERSATION_LINK_MAX ||
    trimmed.length <= CODEX_THREAD_LINK_PREFIX.length ||
    !trimmed.toLowerCase().startsWith(CODEX_THREAD_LINK_PREFIX)
  ) {
    return trimmed;
  }
  const rest = trimmed.slice(CODEX_THREAD_LINK_PREFIX.length);
  const metaIndex = rest.search(/[?#]/);
  const segment = (metaIndex === -1 ? rest : rest.slice(0, metaIndex)).replace(/\/+$/, "");
  // A thread id is a single path segment; deeper paths or embedded whitespace keep the
  // whole paste as the query, so foreign `codex://` URIs still fail to match.
  return segment !== "" && !/[/\s]/.test(segment) ? segment : trimmed;
}

/**
 * The candidate ids a conversation query may legitimately match. Unwrapping a pasted
 * `codex://threads/<id>` link must add a match path, not replace one: a client can
 * literally send a `codex://threads/…` session id, which is hashed whole for storage,
 * so the untouched paste stays a candidate too.
 */
export function logConversationQueryCandidates(query: string): string[] {
  const trimmed = query.trim();
  const unwrapped = unwrapLogConversationQuery(trimmed);
  // A pasted Claude Code metadata.user_id is stored without its per-turn `tk`.
  const session = trimmed.length > LOG_CONVERSATION_ID_INPUT_MAX ? trimmed : claudeSessionUserId(trimmed);
  return [...new Set([unwrapped, trimmed, session])];
}

/**
 * Stored lookup keys for a caller's query. Older rows may already contain the literal value.
 * Yield the literal first so exact matches in the live log need no hashing.
 */
export function* logConversationLookupKeys(query: string): Generator<string> {
  for (const candidate of logConversationQueryCandidates(query)) {
    if (!candidate) continue;
    yield candidate;
    const hashed = normalizeLogConversationId(candidate);
    if (hashed !== undefined) yield hashed;
  }
}

/**
 * Remote Claude Code adds a per-turn attribution token (`tk`) to its metadata.user_id JSON
 * blob. Drop it, as Claude Code itself does, so every turn of one session keeps one identity.
 * Any other user_id, including one that is nothing but `tk`, is returned unchanged.
 */
export function claudeSessionUserId(userId: string): string {
  if (!userId.trimStart().startsWith("{")) return userId;
  try {
    const parsed: unknown = JSON.parse(userId);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && "tk" in parsed) {
      const { tk: _tk, ...rest } = parsed as Record<string, unknown>;
      if (Object.keys(rest).length > 0) return JSON.stringify(rest);
    }
  } catch { /* not JSON */ }
  return userId;
}
