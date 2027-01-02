interface RoutedSend {
  sendId?: string;
  reportComplete?: boolean;
  usage?: unknown;
  observed?: { inputTokens?: number; outputTokens?: number } | null;
}

export const sameSpendTarget = (left: { identityId?: string; poolId?: string }, right: { identityId?: string; poolId?: string }) =>
  left.identityId === right.identityId && left.poolId === right.poolId;

/** A missing or partial receipt keeps its reservation. It is never settled from a sibling. */
export function settleNewestSend(routed: readonly RoutedSend[], resolved: Set<string>,
  settle: (sendId: string, usage: { inputTokens: number; outputTokens: number }) => boolean): boolean {
  if (routed.slice(0, -1).some(send => !send.reportComplete || !send.sendId
    || send.observed !== null && !resolved.has(send.sendId))) return false;
  const entry = routed.at(-1);
  if (!entry?.reportComplete || !entry.sendId || entry.observed === undefined
    || entry.usage !== undefined || resolved.has(entry.sendId)) return false;
  if (entry.observed === null) return true;
  const { inputTokens, outputTokens } = entry.observed;
  if (inputTokens === undefined || outputTokens === undefined || !settle(entry.sendId, { inputTokens, outputTokens })) return false;
  resolved.add(entry.sendId);
  return true;
}
