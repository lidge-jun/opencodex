/**
 * Turns one usage entry into its ledger line, never longer than readers accept.
 *
 * Only the attempt list can grow without bound. Totals, attempt counts and the breakdowns by provider,
 * model and account are computed from that list, so shortening it must not change them:
 * - An attempt that goes is folded into the newest one like it (`foldKey`): its usage is added there, and
 *   `merged` says for how many attempts that one stands.
 * - What was dropped is recorded per target in `droppedAttempts`, and the counters add it back.
 * - Attempts that provably cost nothing go first, oldest first. Once others go as well, their group is
 *   marked, and the cost of the request is unknown instead of too low.
 * - Only a request with thousands of different targets loses the last attempt of some. Those are counted
 *   as `missing`, and every total they would belong to is reported as not fully measured.
 */
import { cacheTokensFromUsage } from "./cache-provenance";
import { spentNothing } from "./entry-cost";
import { USAGE_LEDGER_MAX_ROW_BYTES } from "./ledger-layout";
import type { DroppedUsageAttempts, PersistedUsageAttempt, PersistedUsageEntry } from "./log-normalize";
import { usageDisplayTotalTokens } from "./totals";

type Usage = NonNullable<PersistedUsageAttempt["usage"]>;

const targetKey = (target: { provider: string; model: string }): string => `${target.provider}\0${target.model}`;

/** Attempts with the same key count the same way in every report, so one can stand for all of them. */
function foldKey(attempt: PersistedUsageAttempt): string {
  const { usage } = attempt;
  return JSON.stringify([
    attempt.provider, attempt.model, attempt.accountLogLabel, attempt.accountTag, attempt.credentialSource, attempt.usageStatus,
    attempt.cacheProvenance, attempt.sendCount === 0 || attempt.locallyAnswered === true, spentNothing(attempt),
    attempt.totalTokens !== undefined, usage?.estimated === true,
    // A speed needs both. An attempt without output and one without a duration must not make one together.
    usage ? [Object.keys(usage).sort(), usage.outputTokens > 0, attempt.durationMs > 0] : null,
  ]);
}

function foldedUsage(usages: readonly Usage[], newest: Usage): Usage {
  const sum = (key: "inputTokens" | "outputTokens" | "cachedInputTokens" | "cacheReadInputTokens" | "cacheCreationInputTokens" | "cacheCreation1hInputTokens" | "reasoningOutputTokens") =>
    newest[key] === undefined ? {} : { [key]: usages.reduce((total, usage) => total + (usage[key] ?? 0), 0) };
  const legacyCache = newest.cacheReadInputTokens === undefined && newest.cachedInputTokens !== undefined;
  return {
    inputTokens: 0, outputTokens: 0,
    ...sum("inputTokens"), ...sum("outputTokens"), ...sum("cachedInputTokens"), ...sum("cacheReadInputTokens"),
    ...sum("cacheCreationInputTokens"), ...sum("cacheCreation1hInputTokens"), ...sum("reasoningOutputTokens"),
    // Older adapters report reads and writes in one number, and readers take the writes off again.
    ...(legacyCache ? { cachedInputTokens: usages.reduce((total, usage) => total + (cacheTokensFromUsage(usage).read ?? 0) + (usage.cacheCreationInputTokens ?? 0), 0) } : {}),
    // A checkpoint of one attempt, not an amount.
    ...(newest.contextTotalTokens === undefined ? {} : { contextTotalTokens: newest.contextTotalTokens }),
    ...(newest.estimated ? { estimated: true } : {}),
  };
}

function folded(newest: PersistedUsageAttempt, others: readonly PersistedUsageAttempt[]): PersistedUsageAttempt {
  const all = [...others, newest];
  const total = all.reduce((sum, { usage, totalTokens }) => sum + (usageDisplayTotalTokens(usage, totalTokens) ?? 0), 0);
  return {
    ...newest,
    ...(newest.usage ? { usage: { ...foldedUsage(all.map(attempt => attempt.usage!), newest.usage), ...(newest.usage.totalTokens === undefined ? {} : { totalTokens: total }) } } : {}),
    ...(newest.usage || newest.totalTokens !== undefined ? { totalTokens: total } : {}),
    merged: {
      attempts: others.reduce((sum, { merged }) => sum + 1 + (merged?.attempts ?? 0), newest.merged?.attempts ?? 0),
      durationMs: others.reduce((sum, { durationMs, merged }) => sum + durationMs + (merged?.durationMs ?? 0), newest.merged?.durationMs ?? 0),
    },
  };
}

function withoutAttempts(row: PersistedUsageEntry, dropped: ReadonlySet<number>, newestLike: readonly number[]): PersistedUsageEntry {
  const attempts = row.attempts!;
  const groups = new Map<string, DroppedUsageAttempts>();
  for (const group of row.droppedAttempts ?? []) groups.set(targetKey(group), { ...group });
  const foldInto = new Map<number, PersistedUsageAttempt[]>();
  for (const index of dropped) {
    const attempt = attempts[index]!;
    const key = targetKey(attempt);
    const group = groups.get(key) ?? { provider: attempt.provider, model: attempt.model, count: 0, sends: 0 };
    group.count += 1;
    group.sends += attempt.sendCount;
    if (!spentNothing(attempt)) group.costUnknown = true;
    const newest = newestLike[index]!;
    if (dropped.has(newest)) group.missing = (group.missing ?? 0) + 1;
    else {
      const others = foldInto.get(newest);
      if (others) others.push(attempt); else foldInto.set(newest, [attempt]);
    }
    groups.set(key, group);
  }
  return {
    ...row,
    attempts: attempts.flatMap((attempt, index) => {
      const others = foldInto.get(index);
      return dropped.has(index) ? [] : [others ? folded(attempt, others) : attempt];
    }),
    droppedAttempts: [...groups.values()],
    attemptNormalizationDropped: true,
  };
}

export function usageLedgerLine(row: PersistedUsageEntry): string {
  const fits = (text: string): boolean => Buffer.byteLength(text, "utf-8") <= USAGE_LEDGER_MAX_ROW_BYTES;
  const text = JSON.stringify(row);
  if (fits(text)) return `${text}\n`;
  const attempts = row.attempts ?? [];
  const keys = attempts.map(foldKey);
  const newest = new Map(keys.map((key, index) => [key, index]));
  const newestLike = keys.map(key => newest.get(key)!);
  // Indexes in the order they may go. The last attempt never does.
  const candidates = attempts.map((_, index) => index).slice(0, -1);
  const order = [
    ...candidates.filter(index => newestLike[index] !== index && spentNothing(attempts[index])),
    ...candidates.filter(index => newestLike[index] !== index && !spentNothing(attempts[index])),
    ...candidates.filter(index => newestLike[index] === index),
  ];
  const shortened = (count: number): string => JSON.stringify(withoutAttempts(row, new Set(order.slice(0, count)), newestLike));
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
