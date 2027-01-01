import type { OcxMessage } from "../../types";

/** Index of the last result that answers a call made by the assistant message at each key. */
function lastResultByCallingMessage(messages: readonly OcxMessage[]): Map<number, number> {
  const callingMessage = new Map<string, number>();
  const lastResult = new Map<number, number>();
  messages.forEach((message, index) => {
    if (message.role === "assistant") {
      for (const part of message.content) if (part.type === "toolCall") callingMessage.set(part.id, index);
    } else if (message.role === "toolResult") {
      const caller = callingMessage.get(message.toolCallId);
      if (caller !== undefined) lastResult.set(caller, index);
    }
  });
  return lastResult;
}

/** Earliest message that made a call answered by the trailing batch of tool results. */
function earliestTrailingCall(messages: readonly OcxMessage[]): number {
  let trailingStart = messages.length;
  while (trailingStart > 0 && messages[trailingStart - 1]!.role === "toolResult") trailingStart--;
  let earliest = messages.length;
  for (const result of messages.slice(trailingStart)) {
    if (result.role !== "toolResult") continue;
    const caller = messages.slice(0, trailingStart).findLastIndex(message => message.role === "assistant"
      && message.content.some(part => part.type === "toolCall" && part.id === result.toolCallId));
    if (caller >= 0) earliest = Math.min(earliest, caller);
  }
  return earliest;
}

/**
 * Number of oldest messages to leave out so the history fits `limit`. `sizes` covers every message but
 * the last, which is the current input. Calls and results leave together, and the calls behind a trailing
 * batch of results stay even when they exceed the limit.
 */
export function omittedHistoryCount(messages: readonly OcxMessage[], sizes: readonly number[], limit: number): number {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (total <= limit) return 0;
  // Cut in coarse steps, so that the start of the replay stays the same over several added turns.
  const step = Math.max(1, Math.min(20_000, Math.floor(limit / 10)));
  const dropTarget = Math.ceil((total - limit) / step) * step;
  let omitted = 0;
  let removed = 0;
  while (omitted < sizes.length && removed < dropTarget) removed += sizes[omitted++]!;
  const lastResult = lastResultByCallingMessage(messages.slice(0, sizes.length));
  for (let index = 0; index < omitted; index++) omitted = Math.max(omitted, (lastResult.get(index) ?? -1) + 1);
  while (omitted < sizes.length && messages[omitted]!.role === "toolResult") omitted++;
  return Math.min(omitted, earliestTrailingCall(messages));
}
