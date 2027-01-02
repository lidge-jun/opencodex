import type { ActivityHolds, FingerprintMark, StoredMark } from "../../link/ws-activity-holds";
import type { LinkTurnObserver, VerifiedLinkBinding } from "../link-turn";

export interface LinkSocketTurns {
  /** Undefined until known, null when the socket has no thread id. */
  threadHash: string | null | undefined;
  /** The first turn is logged as a full continuation. */
  turnsSeen: number;
  captures: Map<number, FingerprintMark | "pending" | "unknown" | "done">;
}

function bodyRecord(body: unknown): Record<string, unknown> {
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

function inputItems(body: Record<string, unknown>): unknown[] {
  return Array.isArray(body.input) ? body.input : body.input === undefined ? [] : [body.input];
}

/** Codex's own turn id (client_metadata.turn_id); optional on Codex's side. */
function turnIdOf(body: Record<string, unknown>): string | null {
  const metadata = bodyRecord(body.client_metadata);
  return typeof metadata.turn_id === "string" && metadata.turn_id ? metadata.turn_id : null;
}

/** The expanded input's length and HMAC, with the turn reference. */
function fingerprintCapture(holds: ActivityHolds, body: unknown): FingerprintMark | "unknown" {
  const record = bodyRecord(body);
  const turnId = turnIdOf(record);
  if (!turnId) return "unknown";
  try {
    const items = inputItems(record);
    if (items.length === 0) return "unknown";
    return { n: items.length, inputHmac: holds.inputHmac(items), turnRef: holds.turnRef(turnId) };
  } catch { return "unknown"; }
}

/** Marks that an inference request of the same thread and turn re-sends, because its expanded input starts with
 * the cut request's input. The caller still checks for an upstream-completed terminal. */
export function marksResent(holds: ActivityHolds, linkId: string, threadHash: string | null, body: unknown): StoredMark[] {
  const record = bodyRecord(body);
  if (!threadHash || record.generate === false || !holds.hasMarks(linkId)) return [];
  const turnId = turnIdOf(record);
  if (!turnId) return [];
  try {
    const items = inputItems(record);
    return holds.markCandidates(linkId, threadHash, holds.turnRef(turnId))
      .filter(mark => items.length >= mark.n && holds.inputHmac(items.slice(0, mark.n)) === mark.inputHmac);
  } catch { return []; }
}

/** A terminal without upstream provenance never releases a running mark. */
export function upstreamCompleted(status: string | undefined, source: string | undefined): boolean {
  return status === "completed" && source === "upstream";
}

/** A reference that cannot be made is left out. */
export function linkLogRefs(holds: ActivityHolds, linkId: string, threadId: string, body: unknown): { threadRef?: string; turnRef?: string } {
  const turnId = turnIdOf(bodyRecord(body));
  const ref = (kind: "thread" | "turn", id: string | null): string | null => {
    if (!id) return null;
    try { return holds.logRef(kind, linkId, id); } catch { return null; }
  };
  const threadRef = ref("thread", threadId || threadIdOf(bodyRecord(body)));
  const turnRef = ref("turn", turnId);
  return { ...(threadRef ? { threadRef } : {}), ...(turnRef ? { turnRef } : {}) };
}

function threadIdOf(body: Record<string, unknown>): string | null {
  const metadata = bodyRecord(body.client_metadata);
  return typeof metadata.thread_id === "string" && metadata.thread_id ? metadata.thread_id : null;
}

export function requestThreadHash(holds: ActivityHolds, header: string | null, body: unknown): string | null {
  const threadId = header || threadIdOf(bodyRecord(body));
  try { return threadId ? holds.threadHash(threadId) : null; } catch { return null; }
}

export function linkSocketTurnObserver(
  holds: ActivityHolds, state: LinkSocketTurns, turnId: number, binding: VerifiedLinkBinding, threadIdHeader: () => string,
): LinkTurnObserver {
  const { linkId } = binding;
  state.captures.set(turnId, "pending");
  const ordinal = ++state.turnsSeen;
  let resent: StoredMark[] = [];
  const own = (value: FingerprintMark | "unknown" | "done"): void => { if (state.captures.has(turnId)) state.captures.set(turnId, value); };
  return {
    binding,
    expanded(body, chain) {
      // A delta left for the upstream proves nothing about the full input: unknown, and no match.
      if (chain === "unexpanded") { own("unknown"); resent = []; return; }
      own(fingerprintCapture(holds, body));
      resent = marksResent(holds, linkId, state.threadHash ?? null, body);
    },
    expansionFailed() { own("unknown"); },
    // The upstream is read only as the socket drains.
    pacedReads: true,
    logFields: body => ({ transport: "websocket", first: ordinal === 1, ...linkLogRefs(holds, linkId, threadIdHeader(), body) }),
    terminal(status, source) {
      own("done");
      if (resent.length && state.threadHash && upstreamCompleted(status, source)) holds.releaseMarks(linkId, state.threadHash, resent);
    },
  };
}
