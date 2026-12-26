import type { TranslatorBudget } from "../lib/translator-budget";

const replayBudgets = new WeakSet<TranslatorBudget>();

export function markNativeReplay(budget: TranslatorBudget): void {
  replayBudgets.add(budget);
}

export function hasNativeReplay(budget: TranslatorBudget): boolean {
  return replayBudgets.has(budget);
}

/** Memory a decoded blob holds: one byte per character unless it needs UTF-16 storage. */
export function nativeReplayBytes(blob: string): number {
  return /[^\x00-\x7f]/.test(blob) ? 2 * blob.length : blob.length;
}

/** The body holds the same replay strings, so their charge ends before the whole body is charged. */
export function transferNativeReplayToBody(budget: TranslatorBudget, bodyBytes: number, replayBytes: number): void {
  budget.releaseRetained(replayBytes, { kind: "reasoning" });
  budget.chargeRetained(bodyBytes, { kind: "request_copies" });
}

export function translationBufferMessage(budget: TranslatorBudget): string {
  return hasNativeReplay(budget)
    ? "Replayed native reasoning history exceeded the translation buffer; switch to another model with /model, then run /compact. Another model does not receive this reasoning."
    : "request translation buffer exceeded the safe limit";
}
