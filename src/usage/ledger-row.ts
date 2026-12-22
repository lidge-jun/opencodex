/**
 * Turns one usage entry into its ledger line, never longer than readers accept.
 *
 * Only the attempt list can grow without bound. Cost, attempt counts and the model breakdowns are
 * computed from that list, so shortening it must not change them:
 * - Attempts that provably cost nothing go first, oldest first. The newest attempt of each target stays,
 *   so every provider and model of the request is still there.
 * - What was dropped is recorded per target in `droppedAttempts`, and the counters add it back.
 * - Only if the paid attempts alone are too long do some of them go too. Their group is marked, and the
 *   cost of the request is then unknown instead of too low.
 */
import { spentNothing } from "./entry-cost";
import { USAGE_LEDGER_MAX_ROW_BYTES } from "./ledger-layout";
import type { DroppedUsageAttempts, PersistedUsageAttempt, PersistedUsageEntry } from "./log-normalize";

const targetKey = (target: { provider: string; model: string }): string => `${target.provider}\0${target.model}`;

/** Indexes in the order they may go. The last attempt never does. */
function dropOrder(attempts: readonly PersistedUsageAttempt[]): number[] {
  const newest = new Map<string, number>();
  attempts.forEach((attempt, index) => newest.set(targetKey(attempt), index));
  const kept = new Set(newest.values());
  const free: number[] = [];
  const paid: number[] = [];
  const lastOfTarget: number[] = [];
  attempts.forEach((attempt, index) => {
    if (index === attempts.length - 1) return;
    (kept.has(index) ? lastOfTarget : spentNothing(attempt) ? free : paid).push(index);
  });
  return [...free, ...paid, ...lastOfTarget];
}

function withoutAttempts(row: PersistedUsageEntry, dropped: ReadonlySet<number>): PersistedUsageEntry {
  const groups = new Map<string, DroppedUsageAttempts>();
  for (const group of row.droppedAttempts ?? []) groups.set(targetKey(group), { ...group });
  for (const index of dropped) {
    const attempt = row.attempts![index]!;
    const key = targetKey(attempt);
    const group = groups.get(key) ?? { provider: attempt.provider, model: attempt.model, count: 0, sends: 0 };
    group.count += 1;
    group.sends += attempt.sendCount;
    if (!spentNothing(attempt)) group.costUnknown = true;
    groups.set(key, group);
  }
  return {
    ...row,
    attempts: row.attempts!.filter((_, index) => !dropped.has(index)),
    droppedAttempts: [...groups.values()],
    attemptNormalizationDropped: true,
  };
}

export function usageLedgerLine(row: PersistedUsageEntry): string {
  const fits = (text: string): boolean => Buffer.byteLength(text, "utf-8") <= USAGE_LEDGER_MAX_ROW_BYTES;
  const text = JSON.stringify(row);
  if (fits(text)) return `${text}\n`;
  const order = dropOrder(row.attempts ?? []);
  const shortened = (count: number): string => JSON.stringify(withoutAttempts(row, new Set(order.slice(0, count))));
  // The fewest attempts that make the row fit.
  let low = 1;
  let high = order.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (fits(shortened(middle))) high = middle; else low = middle + 1;
  }
  for (let count = low; count <= order.length; count += 1) {
    const candidate = shortened(count);
    if (fits(candidate)) return `${candidate}\n`;
  }
  throw new Error("a usage row is too long for the ledger even without its attempts");
}
