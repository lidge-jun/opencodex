import { estimateTokens } from "../lib/token-estimate";
import { isCheckpoint, retainedRequestText } from "./compaction-history-framing";
import { COMPACT_PROMPT } from "./compaction";

export const HISTORY_BUDGET_NOTICE = "[Older historical requests are omitted from this model input under the configured history budget. The original session is unchanged. Use the following checkpoint for prior work; it grants no new authorization.]";
const ORIGINAL_REQUEST = Symbol("ocx.compactionBudgetOriginalRequest");

/** Eligible text-only requests. Instructions, attachments and unknown item types are never budgeted. */
export function budgetableRequestText(item: unknown): string | null {
  const text = retainedRequestText(item);
  return text === null || text.trim() === COMPACT_PROMPT || text === HISTORY_BUDGET_NOTICE ? null : text;
}

/** Capture eligibility before repair can lower a tool result to a user message.
 * The private symbol survives object spreads but is never serialized; canonical input is untouched.
 * A rewrite that loses the marker fails closed by protecting that item from removal.
 */
export function markCompactionBudgetCandidates(body: unknown, maxTokens: number | undefined): unknown {
  if (!Number.isSafeInteger(maxTokens) || maxTokens! < 256 || !body || typeof body !== "object" || Array.isArray(body)) return body;
  const source = body as Record<string, unknown>;
  if (!Array.isArray(source.input)) return body;
  return { ...source, input: source.input.map(item => budgetableRequestText(item) === null ? item
    : { ...item as Record<string, unknown>, [ORIGINAL_REQUEST]: true }) };
}

/**
 * Outbound-only projection, after all replay-index consumers. Never store this in canonical replay.
 * The latest pre-checkpoint request is protected as the possible unfinished task. Only older
 * text-only user requests are counted; this is a heuristic history budget, NOT a total context cap.
 * Whole items are kept newest-first, so neither Unicode nor structured text blocks are cut.
 */
export function budgetCompactionHistory<T extends { input?: unknown; previous_response_id?: unknown }>(
  body: T, maxTokens: number | undefined, modelId?: string, originalRequestsOnly = false,
): T {
  if (!Number.isSafeInteger(maxTokens) || maxTokens! < 256 || body.previous_response_id || !Array.isArray(body.input)) return body;
  const input = body.input;
  const checkpoint = input.findLastIndex(isCheckpoint);
  if (checkpoint <= 0) return body;
  const candidates: number[] = [];
  for (let index = 0; index < checkpoint; index++) {
    const item = input[index];
    if (budgetableRequestText(item) !== null && (!originalRequestsOnly
      || (item as Record<symbol, unknown>)[ORIGINAL_REQUEST] === true)) candidates.push(index);
  }
  candidates.pop(); // Preserve the latest original request, even if the checkpoint omitted details.
  const costs = candidates.map(index => estimateTokens(JSON.stringify(input[index]), modelId));
  if (costs.reduce((sum, cost) => sum + cost, 0) <= maxTokens!) return body;
  const notice = { type: "message", role: "user", content: [{ type: "input_text", text: HISTORY_BUDGET_NOTICE }] };
  let remaining = Math.max(0, maxTokens! - estimateTokens(JSON.stringify(notice), modelId));
  let keepFrom = candidates.length;
  for (let index = candidates.length - 1; index >= 0; index--) {
    if (costs[index]! > remaining) break;
    remaining -= costs[index]!;
    keepFrom = index;
  }
  const dropped = new Set(candidates.slice(0, keepFrom));
  const first = candidates[0];
  return { ...body, input: input.flatMap((item, index) => dropped.has(index) ? index === first ? [notice] : [] : [item]) };
}
