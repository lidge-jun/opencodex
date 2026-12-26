/** Process-local circuit breaker. Only opaque identities and counters are retained. */
type Entry = { task: string; turn?: string; updated: number; lastCompact: number; rapid: number; accepted: number };
export const RAPID_COMPACTION_WINDOW_MS = 10 * 60_000;
export const COMPACTION_PROGRESS_REQUESTS = 8;
const TTL_MS = 30 * 60_000;
const MAX_LANES = 1024;

export class CompactionLoopGuard {
  private readonly lanes = new Map<string, Entry>();

  check(input: { lane: string; task: string; turn?: string; compact: boolean; manual?: boolean; limit: number; now: number }): {
    blocked: boolean; accepted(): void;
  } {
    const { lane, task, turn, compact, manual, limit, now } = input;
    for (const [key, entry] of this.lanes) if (now - entry.updated >= TTL_MS) this.lanes.delete(key);
    let entry = this.lanes.get(lane);
    if (!entry || entry.task !== task || (turn !== undefined && entry.turn !== undefined && entry.turn !== turn) || manual) {
      entry = { task, ...(turn ? { turn } : {}), updated: now, lastCompact: 0, rapid: 0, accepted: 0 };
    }
    if (turn !== undefined) entry.turn = turn;
    entry.updated = now;
    this.lanes.delete(lane);
    this.lanes.set(lane, entry);
    while (this.lanes.size > MAX_LANES) this.lanes.delete(this.lanes.keys().next().value!);
    if (compact) {
      if (now - entry.lastCompact >= RAPID_COMPACTION_WINDOW_MS || entry.accepted >= COMPACTION_PROGRESS_REQUESTS) entry.rapid = 0;
      const blocked = !manual && entry.rapid >= limit;
      if (!blocked) {
        if (!manual) entry.rapid++;
        entry.lastCompact = now;
        entry.accepted = 0;
      }
      return { blocked, accepted() {} };
    }
    const current = entry;
    let recorded = false;
    return { blocked: false, accepted: () => {
      // A cancelled/old in-flight request cannot advance a replacement task's guard.
      if (!recorded && this.lanes.get(lane) === current) current.accepted++;
      recorded = true;
    } };
  }

  get size(): number { return this.lanes.size; }
}
