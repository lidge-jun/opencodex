import type { CapturedTurn } from "./types";

type Origin = Pick<CapturedTurn, "id" | "timestamp" | "payloadSource">;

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
