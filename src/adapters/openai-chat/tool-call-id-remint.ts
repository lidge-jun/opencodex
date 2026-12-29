import { isConformingToolCallId, MAX_TOOL_CALL_ID_LENGTH } from "../tool-call-id";
import type { OcxMessage } from "../../types";

/** Remint a tool-call id the client's history already carries. */
export function createToolCallIdReminter(reservedIds: Iterable<string>): (rawId: string) => string {
  const occupied = new Set(reservedIds);
  const nextSuffixByWidthAndPrefix = new Map<string, number>();
  return rawId => {
    if (!occupied.has(rawId)) {
      occupied.add(rawId);
      return rawId;
    }
    // A non-conforming source is sanitized, never dropped: the wire still needs an id, and the
    // occupied check below covers a sanitized form that now equals some other call's id.
    const base = isConformingToolCallId(rawId) ? rawId : rawId.replace(/[^a-zA-Z0-9_-]/g, "_");
    for (let n = 2; ;) {
      // Hyphen, not underscore: an id that extends another id as `<earlier>_<digits>` is parsed by
      // at least one client as a batch sub-call of `<earlier>`, which pairs the second call's
      // result to the first call. A `-<n>` suffix is in the same id family without that reading.
      const suffix = `-${n}`;
      // A wider suffix retains less of the base, so siblings that were separate at -9
      // can converge at -10. Resume in the candidate's actual width/prefix domain.
      const prefix = base.slice(0, Math.max(1, MAX_TOOL_CALL_ID_LENGTH - suffix.length));
      const cursorKey = `${suffix.length}:${prefix}`;
      const next = nextSuffixByWidthAndPrefix.get(cursorKey);
      if (next !== undefined && next > n) { n = next; continue; }
      const candidate = prefix + suffix;
      nextSuffixByWidthAndPrefix.set(cursorKey, n + 1);
      if (!occupied.has(candidate)) {
        occupied.add(candidate);
        return candidate;
      }
      n++;
    }
  };
}

/**
 * Tool-call ids the client's own history has already fixed: every assistant tool call it kept, plus
 * every tool result that answered one.
 */
export function reservedToolCallIdsFromHistory(messages: readonly OcxMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "toolCall") ids.add(part.id);
      }
      continue;
    }
    if (message.role === "toolResult") ids.add(message.toolCallId);
  }
  return ids;
}
