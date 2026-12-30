/** Bounded numeric carry-forward and turn-usage resolution for Cursor conversations. */
import type { OcxUsage } from "../../types";
import { evictOldestMapEntries, pruneTtlMap, touchLruMapEntry } from "./bounded-map";
import { hasAnyCursorWireTokenUsage, type CursorWireTokenUsage } from "./wire-extensions";

const DEFAULT_CONTEXT_USAGE_MAX_ENTRIES = 200;
const DEFAULT_CONTEXT_USAGE_TTL_MS = 60 * 60 * 1_000;

export interface CursorContextUsageControls {
  /** Last observed absolute context size for the same Cursor conversation and uncompacted context epoch. */
  carryForwardTokens?: number;
  /** Persist a fresh checkpoint for later turns in this conversation. */
  recordContextTokens?: (tokens: number) => void;
}

export interface CursorContextUsageTracker {
  controlsForConversation(conversationId: string, options?: { clearPrior?: boolean; storeCheckpoints?: boolean }): CursorContextUsageControls;
  get(conversationId: string): number | undefined;
  record(conversationId: string, tokens: number): void;
  /** Copy numeric carry-forward totals when a conversation id is rotated for replay. */
  rekey(fromConversationId: string, toConversationId: string): void;
  clear(conversationId: string): void;
  clearAll(): void;
}

export interface CursorContextUsageState {
  usage: OcxUsage;
  contextTokens?: number;
  estimatedInputTokens?: number;
  contextCarryForwardTokens?: number;
  recordContextTokens?: (tokens: number) => void;
  turnEndedUsage?: CursorWireTokenUsage;
  modelCallUsage?: CursorWireTokenUsage;
}

interface CursorContextUsageEntry {
  tokens: number;
  updatedAt: number;
}

/** Bounded numeric-only carry-forward for Cursor context usage. */
export function createCursorContextUsageTracker(
  options: { maxEntries?: number; ttlMs?: number; now?: () => number } = {},
): CursorContextUsageTracker {
  const maxEntries = options.maxEntries ?? DEFAULT_CONTEXT_USAGE_MAX_ENTRIES;
  const ttlMs = options.ttlMs ?? DEFAULT_CONTEXT_USAGE_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const entries = new Map<string, CursorContextUsageEntry>();

  const prune = () => {
    pruneTtlMap(entries, now(), ttlMs, entry => entry.updatedAt);
    evictOldestMapEntries(entries, maxEntries);
  };

  const record = (conversationId: string, tokens: number) => {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    prune();
    const existing = entries.get(conversationId);
    const nextTokens = existing && existing.tokens >= tokens ? existing.tokens : tokens;
    touchLruMapEntry(entries, conversationId, { tokens: nextTokens, updatedAt: now() });
    if (!existing || existing.tokens < tokens) prune();
  };

  const get = (conversationId: string): number | undefined => {
    prune();
    const entry = entries.get(conversationId);
    if (!entry) return undefined;
    touchLruMapEntry(entries, conversationId, { tokens: entry.tokens, updatedAt: now() });
    return entry.tokens;
  };

  return {
    controlsForConversation(conversationId, requestOptions = {}) {
      if (requestOptions.clearPrior === true) entries.delete(conversationId);
      const storeCheckpoints = requestOptions.storeCheckpoints !== false;
      const carryForwardTokens = storeCheckpoints ? get(conversationId) : undefined;
      return {
        ...(carryForwardTokens !== undefined ? { carryForwardTokens } : {}),
        ...(storeCheckpoints ? { recordContextTokens: tokens => record(conversationId, tokens) } : {}),
      };
    },
    get,
    record,
    rekey(fromConversationId, toConversationId) {
      if (!fromConversationId || !toConversationId || fromConversationId === toConversationId) return;
      prune();
      const from = entries.get(fromConversationId);
      if (!from) return;
      const to = entries.get(toConversationId);
      const tokens = Math.max(from.tokens, to?.tokens ?? 0);
      entries.delete(fromConversationId);
      touchLruMapEntry(entries, toConversationId, { tokens, updatedAt: now() });
      prune();
    },
    clear(conversationId) {
      entries.delete(conversationId);
    },
    clearAll() {
      entries.clear();
    },
  };
}

export function observeContextTokens(state: CursorContextUsageState, usedTokens: number): void {
  if (!Number.isFinite(usedTokens) || usedTokens <= 0) return;
  if (usedTokens > (state.contextTokens ?? 0)) state.contextTokens = usedTokens;
  state.recordContextTokens?.(usedTokens);
}

export function reportableContextTokens(state: CursorContextUsageState): number | undefined {
  const current = state.contextTokens;
  const carry = state.contextCarryForwardTokens;
  if (current === undefined) return carry;
  if (carry === undefined) return current;
  return Math.max(current, carry);
}

export function usageFromContextTokens(state: CursorContextUsageState, contextTokens: number): OcxUsage {
  return {
    ...state.usage,
    inputTokens: Math.max(0, contextTokens - state.usage.outputTokens),
    totalTokens: contextTokens,
  };
}

function authoritativeTurnUsage(state: CursorContextUsageState): CursorWireTokenUsage | undefined {
  if (hasAnyCursorWireTokenUsage(state.turnEndedUsage)) return state.turnEndedUsage;
  if (hasAnyCursorWireTokenUsage(state.modelCallUsage)) return state.modelCallUsage;
  return undefined;
}

function attachAuthoritativeDetails(base: OcxUsage, authoritative: CursorWireTokenUsage): OcxUsage {
  const out: OcxUsage = { ...base };
  if (authoritative.cacheReadTokens !== undefined && authoritative.cacheReadTokens > 0) {
    out.cachedInputTokens = authoritative.cacheReadTokens;
    out.cacheReadInputTokens = authoritative.cacheReadTokens;
  }
  if (authoritative.cacheWriteTokens !== undefined && authoritative.cacheWriteTokens > 0) {
    out.cacheCreationInputTokens = authoritative.cacheWriteTokens;
  }
  if (authoritative.reasoningTokens !== undefined && authoritative.reasoningTokens > 0) {
    out.reasoningOutputTokens = authoritative.reasoningTokens;
  }
  return out;
}

/** Resolve turn usage in order: authoritative wire counts, checkpoint, carry-forward, estimate, raw. */
export function resolvedTurnUsage(state: CursorContextUsageState): OcxUsage {
  const authoritative = authoritativeTurnUsage(state);
  const contextTokens = reportableContextTokens(state);
  if (authoritative) {
    const outputTokens = authoritative.outputTokens ?? state.usage.outputTokens;
    if (contextTokens !== undefined) {
      const inputTokens = authoritative.inputTokens ?? Math.max(0, contextTokens - outputTokens);
      return attachAuthoritativeDetails({
        inputTokens,
        outputTokens,
        totalTokens: contextTokens,
        contextTotalTokens: contextTokens,
        estimated: false,
        upstreamReported: true,
      }, authoritative);
    }
    const inputTokens = authoritative.inputTokens ?? state.estimatedInputTokens ?? state.usage.inputTokens;
    return attachAuthoritativeDetails({
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      estimated: false,
      upstreamReported: true,
    }, authoritative);
  }
  if (contextTokens !== undefined) return usageFromContextTokens(state, contextTokens);
  const estimate = state.estimatedInputTokens;
  if (estimate !== undefined) {
    return {
      ...state.usage,
      inputTokens: estimate,
      totalTokens: estimate + state.usage.outputTokens,
      estimated: true,
    };
  }
  return { ...state.usage };
}
