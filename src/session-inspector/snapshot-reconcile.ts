import type { CapturedTurn } from "./types";

type Origin = Pick<CapturedTurn, "id" | "timestamp" | "payloadSource">;

// Keep only bounded fingerprints in the snapshot. They can disambiguate
// two loaded captures after an interruption, never authorize a disk write.
export const MAX_SNAPSHOT_SOURCES = 8;
type RelocatedTurn = CapturedTurn & { priorCaptures?: string[] };

function history(turn: RelocatedTurn): string[] {
  const values = turn.priorCaptures;
  return Array.isArray(values) && values.length <= MAX_SNAPSHOT_SOURCES
    && values.every(v => typeof v === "string" && /^[0-9a-f]{64}$/.test(v)) ? values : [];
}

function fingerprint(session: string, turn: RelocatedTurn): string {
  return Bun.CryptoHasher.hash("sha256", JSON.stringify([
    session, turn.id, turn.timestamp, turn.payloadSource, history(turn),
  ]), "hex");
}

export function markRelocation(next: RelocatedTurn, previous: CapturedTurn, source: string, same: boolean): void {
  const origins = history(previous);
  if (!same) next.priorCaptures = [...origins.slice(1 - MAX_SNAPSHOT_SOURCES), fingerprint(source, previous)];
  else if (origins.length) next.priorCaptures = origins;
}

export function reconcileLoadedCopies<T extends { id: string; turns: CapturedTurn[] }>(
  sessions: Map<string, T>, repair: (session: T) => void,
): void {
  const receipts = new Map<string, { id: string; turn: CapturedTurn }>();
  const moved = new Set<string>();
  for (const session of sessions.values()) {
    for (const turn of session.turns) {
      for (const tag of history(turn)) {
        receipts.set(tag, { id: session.id, turn });
        moved.add(turn.id);
      }
    }
  }
  if (!moved.size) return;
  for (const session of sessions.values()) {
    const retained = session.turns.filter(turn => {
      if (!moved.has(turn.id)) return true;
      const receipt = receipts.get(fingerprint(session.id, turn));
      return !receipt || receipt.id === session.id || receipt.turn.id !== turn.id
        || receipt.turn.timestamp !== turn.timestamp;
    });
    if (retained.length === session.turns.length) continue;
    if (!retained.length) sessions.delete(session.id);
    else {
      session.turns = retained;
      repair(session);
    }
  }
}

export function lostRawInput(previous: CapturedTurn, next: CapturedTurn): boolean {
  return (previous.rawBodyJson !== undefined || previous.rawBodyTruncated !== undefined)
    && next.rawBodyJson === undefined && next.rawBodyTruncated === undefined;
}

function sameRecord(a: CapturedTurn, b: Origin): boolean {
  return a.id === b.id && a.timestamp === b.timestamp && a.payloadSource === b.payloadSource;
}

// A retry can reuse an ID. A partial retry cannot authorize replacing an
// already saved answer. Turn numbers and tree positions can change on repair.
function covers(saved: CapturedTurn, current: CapturedTurn): boolean {
  if (!sameRecord(saved, current) || saved.settingsFingerprint !== current.settingsFingerprint) return false;
  for (const key of [
    "rawBodyJson", "upstreamResponseId", "completedAt", "status", "durationMs", "firstOutputMs",
  ] as const) {
    if (saved[key] !== undefined && saved[key] !== current[key]) return false;
  }
  if (saved.responseCaptureOmitted && !current.responseCaptureOmitted && !current.responseBlocks?.length) return false;
  return Bun.deepEquals(saved.blocks, current.blocks)
    && (!saved.responseBlocks || Bun.deepEquals(saved.responseBlocks, current.responseBlocks))
    && (!saved.usage || Bun.deepEquals(saved.usage, current.usage));
}

/** Reconcile against the actual file on every attempt, including a partial prior cleanup. */
export function retireSavedTurn(saved: CapturedTurn[], live: CapturedTurn[], move: Origin) {
  const available = new Map(live.map(turn => [turn.id, turn]));
  const turns: CapturedTurn[] = [];
  let complete = true;
  let changed = false;
  for (const previous of saved) {
    if (sameRecord(previous, move)) {
      changed = true;
      continue;
    }
    const current = available.get(previous.id);
    available.delete(previous.id);
    if (!current || !covers(previous, current)) {
      // Another pending move, an independently evicted turn or an incomplete retry.
      turns.push(previous);
      complete = false;
    } else {
      turns.push({ ...current });
      if (!Bun.deepEquals(previous, current)) changed = true;
    }
  }
  for (const current of available.values()) {
    if (current.id === move.id || current.timestamp < move.timestamp) continue;
    turns.push({ ...current });
    changed = true;
  }
  return { turns, complete, changed };
}
