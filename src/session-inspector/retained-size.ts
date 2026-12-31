import type { CapturedTurn } from "./types";

export function memoryVictims(session: { turns: CapturedTurn[] }, protectedIds?: ReadonlySet<string>): CapturedTurn[] {
  return session.turns.filter(turn => !protectedIds?.has(turn.id)).sort((a, b) => {
    if (a.inFlight !== b.inFlight) return a.inFlight ? 1 : -1;
    return a.timestamp - b.timestamp;
  });
}

export const MEMORY_LIMIT_DEFAULTS = {
  maxTurnBytes: 16 * 1024 * 1024,
  maxSessionBytes: 64 * 1024 * 1024,
  maxTotalBytes: 128 * 1024 * 1024,
};

/** Conservative expanded-size accounting without serializing another copy of captured content. */
export function expandedRetainedBytes(value: unknown, limit = Number.MAX_SAFE_INTEGER): number {
  const seen = new Set<object>();
  type Frame = { value: unknown } | { array: unknown[]; index: number } | {
    record: Record<string, unknown>;
    keys: string[];
    index: number;
  };
  const stack: Frame[] = [{ value }];
  let total = 0;
  while (stack.length > 0 && total <= limit) {
    const frame = stack.pop()!;
    if ("array" in frame) {
      if (frame.index < frame.array.length) {
        stack.push({ ...frame, index: frame.index + 1 }, { value: frame.array[frame.index] });
      }
      continue;
    }
    if ("record" in frame) {
      if (frame.index < frame.keys.length) {
        const key = frame.keys[frame.index]!;
        stack.push({ ...frame, index: frame.index + 1 }, { value: key }, { value: frame.record[key] });
      }
      continue;
    }
    const current = frame.value;
    if (typeof current === "string") {
      total += Math.max(Buffer.byteLength(current, "utf8"), current.length * 2);
    } else if (typeof current === "number" || typeof current === "bigint") {
      total += 8;
    } else if (typeof current === "boolean") {
      total += 4;
    } else if (current && typeof current === "object" && !seen.has(current)) {
      seen.add(current);
      if (Array.isArray(current)) {
        total += 32 + current.length * 8;
        if (total <= limit && current.length > 0) stack.push({ array: current, index: 0 });
      } else {
        const record = current as Record<string, unknown>;
        const keys = Object.keys(record);
        total += 64 + keys.length * 16;
        if (total <= limit && keys.length > 0) stack.push({ record, keys, index: 0 });
      }
    }
  }
  return total > limit ? limit + 1 : total;
}
