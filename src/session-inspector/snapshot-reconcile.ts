import type { CapturedTurn } from "./types";

type Origin = Pick<CapturedTurn, "id" | "timestamp" | "payloadSource">;

// A receipt alone is insufficient. Only matching loaded copies can establish
// a pending cleanup, which must recheck the source before writing.
export const MAX_SNAPSHOT_SOURCES = 8;
type RelocatedTurn = CapturedTurn & { priorCaptures?: string[] };

// Pending cleanup lives only as long as the destination turn. Object spreads carry it,
// JSON serialization does not. Never retire a different incarnation of the same request.
export const movedFrom = Symbol("movedFrom");
export type Move = Origin & {
  source: string; token?: symbol; recovered?: string;
};
export type MovingTurn = CapturedTurn & { [movedFrom]?: Move[] };

export function rememberLoadedMove(source: string, old: CapturedTurn, destination: MovingTurn, tag: string, token?: symbol): boolean {
  // Only two matching loaded sessions qualify. A receipt alone never authorizes a disk edit.
  const moves = destination[movedFrom] ??= [];
  if (moves.length >= MAX_SNAPSHOT_SOURCES) return false;
  moves.push({ source, id: old.id, timestamp: old.timestamp, payloadSource: old.payloadSource, recovered: tag, token });
  return true;
}

function history(turn: RelocatedTurn): string[] {
  const values = turn.priorCaptures;
  return Array.isArray(values) && values.length <= MAX_SNAPSHOT_SOURCES
    && values.every(v => typeof v === "string" && /^[0-9a-f]{64}$/.test(v)) ? values : [];
}

export function fingerprint(session: string, turn: RelocatedTurn): string {
  return Bun.CryptoHasher.hash("sha256", JSON.stringify([
    session, turn.id, turn.timestamp, turn.payloadSource, history(turn),
  ]), "hex");
}

export function markRelocation(next: RelocatedTurn, previous: CapturedTurn, source: string, same: boolean): void {
  const origins = history(previous);
  if (!same) next.priorCaptures = [...origins.slice(1 - MAX_SNAPSHOT_SOURCES), fingerprint(source, previous)];
  else if (origins.length) next.priorCaptures = origins;
}

/** Fit the receipt as part of the turn and remember any raw input only the source still has. */
export function splitLoadedTurns(source: string, originals: MovingTurn[], fit: (t: CapturedTurn) => boolean) {
  let adjusted = false;
  const turns = originals.map(old => {
    const next = { ...old };
    markRelocation(next, old, source, false);
    if (!fit(next) || lostRawInput(old, next)) adjusted = true;
    return next;
  });
  return { turns, adjusted };
}

export function deferSplit(
  source: string, originals: CapturedTurn[], destination: MovingTurn[], token: symbol,
): number {
  const previous = new Map(originals.map(old => [old.id, old]));
  let pending = 0;
  for (const turn of destination) {
    const old = previous.get(turn.id);
    if (!old || turn.timestamp !== old.timestamp || lostRawInput(old, turn)) continue;
    const tag = fingerprint(source, old);
    if (history(turn).includes(tag) && rememberLoadedMove(source, old, turn, tag, token)) pending++;
  }
  return pending;
}

export function reconcileLoadedCopies<T extends { id: string; turns: CapturedTurn[] }>(
  sessions: Map<string, T>, repair: (session: T) => void,
  remember: (source: string, old: CapturedTurn, destination: CapturedTurn, tag: string) => boolean,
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
      const tag = fingerprint(session.id, turn);
      const receipt = receipts.get(tag);
      if (!receipt || receipt.id === session.id || receipt.turn.id !== turn.id
        || receipt.turn.timestamp !== turn.timestamp) return true;
      // In a chain the intermediate copy may itself be retired. Do not attach
      // the obligation to a turn which will disappear in this same pass.
      let target = receipt;
      for (let step = 0; step < MAX_SNAPSHOT_SOURCES; step++) {
        const next = receipts.get(fingerprint(target.id, target.turn));
        if (!next || next.id === target.id || next.turn.id !== turn.id || next.turn.timestamp !== turn.timestamp) {
          return target.id === session.id || !remember(session.id, turn, target.turn, tag);
        }
        target = next;
      }
      return true;
    });
    if (retained.length === session.turns.length) continue;
    if (!retained.length) sessions.delete(session.id);
    else {
      session.turns = retained;
      repair(session);
    }
  }
}

/** Group both formats under a single disk slot before selecting the oldest files. */
export function savedFilesPastLimit(
  names: Iterable<string>, limit: number, protect: ReadonlySet<string>,
  stemOf: (name: string) => string | undefined, modified: (name: string) => number | undefined,
  active: ReadonlySet<string> = new Set(),
): string[] {
  const files = new Map<string, { time: number; names: string[] }>();
  for (const name of names) {
    const stem = stemOf(name);
    if (!stem) continue;
    const time = modified(name);
    if (time === undefined) continue;
    const entry = files.get(stem) ?? { time: 0, names: [] };
    entry.time = Math.max(entry.time, time);
    entry.names.push(name);
    files.set(stem, entry);
  }
  return [...files].filter(([stem]) => !protect.has(stem)).sort(([a, x], [b, y]) =>
    Number(active.has(a)) - Number(active.has(b)) || x.time - y.time || a.localeCompare(b))
    .slice(0, Math.max(0, files.size - limit)).flatMap(([, entry]) => entry.names);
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

function returned(saved: CapturedTurn, current: CapturedTurn, source: string): boolean {
  return current.id === saved.id && current.timestamp === saved.timestamp
    && saved.completedAt === undefined && saved.status === undefined && !saved.responseBlocks?.length
    && !saved.upstreamResponseId && !saved.usage && !lostRawInput(saved, current)
    && history(current).includes(fingerprint(source, saved));
}

export function savedTurnsCovered(saved: CapturedTurn[], live: CapturedTurn[], source: string): boolean {
  const available = new Map(live.map(t => [t.id, t]));
  return saved.every(previous => {
    const current = available.get(previous.id);
    return !!current && (covers(previous, current) || returned(previous, current, source));
  });
}

/** Reconcile against the actual file on every attempt, including a partial prior cleanup. */
export function retireSavedTurn(saved: CapturedTurn[], live: CapturedTurn[], move: Origin & { source: string }) {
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
    if (!current || (!covers(previous, current) && !returned(previous, current, move.source))) {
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
