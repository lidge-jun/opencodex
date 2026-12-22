import type { TranslatorBudget } from "../lib/translator-budget";

const replayBudgets = new WeakSet<TranslatorBudget>();

export function markNativeReplay(budget: TranslatorBudget): void {
  replayBudgets.add(budget);
}

export function hasNativeReplay(budget: TranslatorBudget): boolean {
  return replayBudgets.has(budget);
}

export function transferNativeReplayToBody(budget: TranslatorBudget, bodyBytes: number, replayBytes: number): void {
  budget.chargeRetained(bodyBytes, { kind: "request_copies" });
  budget.releaseRetained(replayBytes, { kind: "reasoning" });
}

export function translationBufferMessage(budget: TranslatorBudget): string {
  return hasNativeReplay(budget)
    ? "Replayed native reasoning history exceeded the translation buffer; run /compact to reduce the conversation history."
    : "request translation buffer exceeded the safe limit";
}
